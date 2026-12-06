// Invoice PDFs to AFAS: FiEntries has no field for a file, so each document goes as a dossier item (KnSubject) on the purchase invoice at the creditor (docs/ledger.md).
import fs from "node:fs"
import path from "node:path"
import crypto from "node:crypto"
import { LIMITS, inSubledger } from "./afas.js"
import { writeLog } from "./afas-post.js"

export const DEFAULT_MAX_BYTES = 10 * 1024 * 1024

/** A document such as taxhacker:<id> lives elsewhere, not in the company folder (as in cli.js refresh). */
export const isReference = (d) => /^[a-z][a-z0-9+.-]+:/i.test(d)

const sha256Of = (bytes) => crypto.createHash("sha256").update(bytes).digest("hex")
const inside = (root, p) => {
  const rel = path.relative(root, p)
  return rel !== "" && rel !== ".." && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel)
}

/** The file behind a document, or what is wrong with it; a link that leads out of the folder counts as outside. */
function fileOf(root, document, max) {
  const full = path.resolve(root, document)
  if (!inside(root, full)) return { problem: "is outside the company folder" }
  let real
  try {
    real = fs.realpathSync(full)
  } catch {
    return { problem: "is missing" }
  }
  if (!inside(root, real)) return { problem: "links to a file outside the company folder" }
  const st = fs.statSync(real)
  if (!st.isFile()) return { problem: "is not a file" }
  if (st.size === 0) return { problem: "is empty" }
  if (st.size > max) return { problem: `is ${st.size} bytes, above the limit of ${max} (ledger.afas.attachments.max_bytes)` }
  try {
    return { filePath: real, bytes: st.size, sha256: sha256Of(fs.readFileSync(real)) }
  } catch (err) {
    return { problem: `cannot be read (${err.code || err.message})` }
  }
}

/** The tag's code: the file's hash, or for two identical files on one entry a hash of its name as well, so each finds its own dossier item. */
const tagOf = (document, sha, shas) => (shas.filter((s) => s === sha).length > 1 ? sha256Of(`${document}\0${sha}`) : sha).slice(0, 8)

/** The documents to upload, checked before any call so a bad file stops the send, not half of it (spec 6 Dec 2026): per creditor invoice of this plan or the log, those its log lacks. */
export function preflightAttachments(j, afas, log, { to, dir, plan }) {
  const end = `${to}-31`
  const max = afas.attachments?.max_bytes || DEFAULT_MAX_BYTES
  const root = fs.realpathSync(dir)
  const planned = new Map(plan.items.filter((i) => i.kind === "new").map((i) => [i.id, i]))
  const out = { items: [], problems: [], withoutDocuments: [] }
  for (const x of j.entries) {
    if (x.date > end || !inSubledger(x, afas)) continue
    const p = log.entries[x.id]
    const it = planned.get(x.id)
    // A waiting change, even one booked after a closed period, gets its documents with the version it brings, never on the invoice it is about to reverse.
    // Only the entries that wait hold back their documents; a waiting month without its list of ids holds back the whole month.
    const waits = plan.waiting && (plan.waiting.ids ? plan.waiting.ids.includes(x.id) : x.date.slice(0, 7) >= plan.waiting.from)
    const target = it?.invoice_id ? it : !it && !waits && p?.invoice_id ? p : null
    if (!target) continue
    const docs = x.documents || []
    const local = [...new Set(docs.filter((d) => !isReference(d)))]
    const files = new Map(local.map((d) => [d, fileOf(root, d, max)]))
    const shas = [...files.values()].map((f) => f.sha256).filter(Boolean)
    if (!local.length) out.withoutDocuments.push(`${target.voucher} ${x.description}${docs.length ? ` (only ${docs.join(", ")}, outside the folder)` : ""}`)
    for (const document of local) {
      const f = files.get(document)
      if (f.problem) {
        out.problems.push(`${target.voucher}: ${document} ${f.problem}. Restore or fix the file, or pass --no-attachments to post without PDFs`)
        continue
      }
      const done = p?.attachments?.[document]
      if (done && done.sha256 === f.sha256 && done.invoice_id === target.invoice_id) continue
      out.items.push({ id: x.id, voucher: target.voucher, invoice_id: target.invoice_id, document, description: x.description, filePath: f.filePath, fileName: path.basename(document), bytes: f.bytes, sha256: f.sha256, tag: `[${target.voucher}:${tagOf(document, f.sha256, shas)}]` })
    }
  }
  return out
}

/** The KnSubject body: a dossier item of the configured type on the purchase invoice, its description ending in the tag that finds it again after a lost answer. */
export function subjectPayload(att, afas) {
  const bytes = fs.readFileSync(att.filePath)
  if (sha256Of(bytes) !== att.sha256) throw new Error(`${att.document} changed after the check before sending. Run fm afas post --send again`)
  const a = afas.attachments
  return {
    KnSubject: {
      Element: {
        Fields: { StId: a.subject_type, Ds: [att.description.slice(0, LIMITS.Ds - att.tag.length - 1), att.tag].filter(Boolean).join(" ") },
        Objects: {
          KnSubjectLink: { Element: { Fields: { DoCRM: true, SfTp: "11", SfId: String(afas.creditor), ...(a.bc_id ? { BcId: String(a.bc_id) } : {}), PiUn: afas.unit, PiTp: 1, PiId: att.invoice_id } } },
          KnSubjectAttachment: { Element: { Fields: { FileName: att.fileName.slice(0, 255), FileStream: bytes.toString("base64") } } },
        },
      },
    },
  }
}

function record(log, att, sbId, at) {
  const p = log.entries[att.id]
  if (p?.invoice_id === att.invoice_id) p.attachments = { ...(p.attachments || {}), [att.document]: { sha256: att.sha256, invoice_id: att.invoice_id, sb_id: sbId, uploaded_at: at } }
  log.history.push({ at, kind: "attachment", id: att.id, voucher: att.voucher, invoice_id: att.invoice_id, document: att.document, sha256: att.sha256, sb_id: sbId })
}

/** AFAS's dossier items with the tag; a failed read stops all, so nothing goes twice (spec 6 Dec 2026). The brackets stay out of the filter: in a SQL LIKE they are a character class. */
export async function subjectsWith(client, tag) {
  try {
    return await client.rows("Profit_Subjects", { Description: tag.replace(/^\[|\]$/g, "") }, { operators: { Description: 6 } })
  } catch (err) {
    const fix = /HTTP (401|403|404)\b/.test(err.message) ? "the token cannot read the GetConnector Profit_Subjects: ask the AFAS administrator to add it to the app connector" : "run again when AFAS answers"
    throw new Error(`the upload ${tag} has no answer, and AFAS's dossier could not be read to settle it (${err.message}); ${fix}. Nothing was sent, so no document goes to AFAS twice`)
  }
}

/** An upload whose answer was lost is settled by AFAS's dossier: there, it is logged; not there, it is planned again. */
export function settlePendingAttachment(log, subjects, now = () => new Date().toISOString()) {
  const att = log.pending_attachment
  if (!att) return null
  // A dossier item the log already holds for another document is that one's, even under the same tag.
  const claimed = new Set([...Object.entries(log.entries[att.id]?.attachments || {}).filter(([d]) => d !== att.document).map(([, a]) => a.sb_id), ...log.history.filter((h) => h.kind === "attachment" && !(h.id === att.id && h.document === att.document)).map((h) => h.sb_id)].filter((v) => v != null).map(String))
  const found = subjects.find((r) => String(r.Description ?? r.Ds ?? "").includes(att.tag) && !claimed.has(String(r.SubjectId ?? r.SbId)))
  if (found) record(log, att, found.SubjectId ?? found.SbId ?? null, now())
  log.pending_attachment = null
  return { document: att.document, voucher: att.voucher, tag: att.tag, saved: Boolean(found) }
}

/** One call per document, with a pending mark before each, as sendPlan does for entries; a document only goes to an invoice the log says AFAS holds. */
export async function sendAttachments(attPlan, { client, file, log, afas, now = () => new Date().toISOString() }) {
  if (attPlan.problems.length) throw new Error(`no document sent: ${attPlan.problems.join("; ")}`)
  if (log.pending_attachment) throw new Error(`the upload ${log.pending_attachment.tag} has no answer yet: settle it against AFAS first (fm afas post --send does)`)
  const sent = []
  const skipped = []
  for (const att of attPlan.items) {
    // A purchase whose posting failed gets its document on the run that posts it.
    if (log.entries[att.id]?.invoice_id !== att.invoice_id) {
      skipped.push(att)
      continue
    }
    let body
    try {
      body = subjectPayload(att, afas)
    } catch (err) {
      return { sent, skipped, failed: { item: att, error: err.message, unknown: false } }
    }
    const { filePath, description, ...mark } = att
    log.pending_attachment = mark
    writeLog(file, log)
    let res
    try {
      res = await client.post("KnSubject", body)
    } catch (err) {
      if (err.refused) {
        log.pending_attachment = null
        writeLog(file, log)
        return { sent, skipped, failed: { item: att, error: err.message, unknown: false } }
      }
      return { sent, skipped, failed: { item: att, error: `${err.message}. No answer from AFAS: whether it saved ${att.document} is unknown; the next --send looks for ${att.tag} in AFAS's dossier before anything else`, unknown: true } }
    }
    const sbId = res?.results?.KnSubject?.SbId ?? null
    record(log, att, sbId, now())
    log.pending_attachment = null
    writeLog(file, log)
    sent.push({ id: att.id, voucher: att.voucher, invoice_id: att.invoice_id, document: att.document, sb_id: sbId })
  }
  return { sent, skipped, failed: null }
}
