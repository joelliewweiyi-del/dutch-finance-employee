// Fetch bank transactions into a company's inbox. Today: Qonto, for every account in
// entity.json with "bank": "qonto" and an IBAN. The next `fm run` imports the file.
// The receipts and invoices attached to those transactions go to documents/, where the read step
// finds them.
import fs from "node:fs"
import path from "node:path"
import crypto from "node:crypto"
import { loadEntity } from "../entity.js"
import { fetchQontoRaw, fetchQontoBalance, fetchQontoAttachment } from "../import/qonto.js"

const day = (ms) => new Date(ms).toISOString().slice(0, 10)

/** Fetch Qonto for one company. `credentials` is { user, secret } or null. */
export async function fetchQonto(dir, { credentials, daysBack = 40, today, fetchImpl, clock }) {
  const e = loadEntity(dir)
  const accounts = (e.config.accounts || []).filter((a) => a.bank === "qonto")
  if (!accounts.length) return { entity: e.config.name, skipped: "no Qonto account" }
  if (!credentials?.secret) return { entity: e.config.name, skipped: "no Qonto API key stored" }
  if (!accounts.some((a) => a.iban)) return { entity: e.config.name, skipped: "no Qonto IBAN in entity.json" }
  const now = Date.parse(today)
  let fetched = 0
  const files = []
  const raws = []
  for (const acc of accounts.filter((a) => a.iban)) {
    // Fetch from a week before the newest line already in the ledger, so a long gap is filled.
    // Without any line yet, fetch from the company's start date. Overlap is harmless: ids dedupe.
    const last = e.bank.filter((l) => l.source === "qonto" && l.account === acc.iban).reduce((m, l) => (l.date > m ? l.date : m), "")
    let from = last ? day(Date.parse(last) - 7 * 86400000) : e.config.start || day(now - 400 * 86400000)
    if (from > day(now - daysBack * 86400000)) from = day(now - daysBack * 86400000)
    const raw = await fetchQontoRaw({ login: credentials.user, secretKey: credentials.secret, iban: acc.iban, from, to: today, fetchImpl })
    const balance = await fetchQontoBalance({ login: credentials.user, secretKey: credentials.secret, iban: acc.iban, fetchImpl, ...(clock ? { now: clock } : {}) }).catch(() => null)
    fs.mkdirSync(e.p.inbox, { recursive: true })
    let out = path.join(e.p.inbox, `qonto-${acc.iban}-${today}.json`)
    // A file not yet imported is never replaced: the next import reads both, and ids dedupe.
    for (let i = 2; fs.existsSync(out); i++) out = path.join(e.p.inbox, `qonto-${acc.iban}-${today}-${i}.json`)
    // Today is not complete yet, so the data covers up to yesterday.
    fs.writeFileSync(out, JSON.stringify({ iban: acc.iban, covered_until: day(now - 86400000), ...(balance ? { balance } : {}), transactions: raw }, null, 1))
    fetched += raw.length
    files.push(out)
    raws.push(...raw)
  }
  // The transactions are saved already: an attachment that fails is reported, never fatal.
  let attachments
  try {
    attachments = await pullAttachments(e, raws, { credentials, today, fetchImpl, clock })
  } catch (err) {
    attachments = { saved: [], duplicates: [], skipped: [], errors: [typeof err?.message === "string" ? err.message : String(err)] }
  }
  return { entity: e.config.name, fetched, files, attachments }
}

const sha256 = (bytes) => crypto.createHash("sha256").update(bytes).digest("hex")

/** Write aside, then rename: a crash never leaves half a file under the real name. */
function writeAtomic(file, data) {
  fs.mkdirSync(path.dirname(file), { recursive: true })
  fs.writeFileSync(`${file}.tmp`, data)
  fs.renameSync(`${file}.tmp`, file)
}

/** A name from Qonto, made safe: no folder part, no odd characters, at most 60 characters. */
function safeBase(fileName, ext) {
  let base = path.basename(String(fileName).replace(/\\/g, "/"))
  if (path.extname(base).toLowerCase() === ext) base = base.slice(0, -ext.length)
  base = base.replace(/[^\w.\- ]+/g, "-").replace(/^[.\s-]+|[.\s]+$/g, "").slice(0, 60)
  return base || "attachment"
}

/**
 * Download every attachment of the fetched transactions that no run saw yet. An id is remembered
 * in state/ (never inbox/, which the import scans) once it is saved, found to be a copy of a file
 * in documents/ (a receipt Gmail brought already), or of a type the reader cannot read. An id
 * that failed is not remembered, so the next run tries it again.
 */
async function pullAttachments(e, raws, { credentials, today, fetchImpl, clock }) {
  const out = { saved: [], duplicates: [], skipped: [], errors: [] }
  // One attachment can sit on several lines (Qonto's monthly fee invoice): download it once, under the earliest date.
  // The date becomes part of a file name: only a plain YYYY-MM-DD may pass.
  const isDay = (d) => /^\d{4}-\d{2}-\d{2}$/.test(d)
  const safeToday = isDay(String(today ?? "").slice(0, 10)) ? String(today).slice(0, 10) : "unknown-date"
  const dates = new Map()
  for (const t of raws) {
    const rawDate = String(t.settled_at || t.emitted_at || "").slice(0, 10)
    const date = isDay(rawDate) ? rawDate : safeToday
    for (const id of t.attachment_ids || []) if (!dates.has(id) || date < dates.get(id)) dates.set(id, date)
  }
  const stateFile = path.join(e.p.dir, "state", "qonto-attachments-seen.json")
  let state = { seen: {} }
  if (fs.existsSync(stateFile)) {
    try {
      state = JSON.parse(fs.readFileSync(stateFile, "utf8"))
    } catch (err) {
      throw new Error(`Qonto attachments: ${stateFile} is damaged (${err.message}); repair it, or remove it and the next run checks every attachment again by content`)
    }
  }
  const todo = [...dates].filter(([id]) => !state.seen[id])
  if (!todo.length) return out
  // Content of what documents/ holds already, so a receipt from another source is not saved twice.
  fs.mkdirSync(e.p.documents, { recursive: true })
  const known = new Map()
  for (const f of fs.readdirSync(e.p.documents, { withFileTypes: true })) {
    if (f.isFile() && !f.name.endsWith(".tmp")) known.set(sha256(fs.readFileSync(path.join(e.p.documents, f.name))), f.name)
  }
  const at = clock ? clock() : new Date().toISOString()
  for (const [id, date] of todo) {
    try {
      const a = await fetchQontoAttachment({ login: credentials.user, secretKey: credentials.secret, id, fetchImpl })
      if (a.skipped) {
        state.seen[id] = { at, file: null, sha256: null, status: "unsupported" }
        out.skipped.push(`${id}: ${a.skipped} (${a.fileName || a.contentType || "no name"})`)
        continue
      }
      const hash = sha256(a.bytes)
      if (known.has(hash)) {
        const file = `documents/${known.get(hash)}`
        state.seen[id] = { at, file, sha256: hash, status: "duplicate" }
        out.duplicates.push(file)
        continue
      }
      const stem = `qonto-${date}-${String(id).slice(0, 8).replace(/[^\w-]/g, "-")}-${safeBase(a.fileName, a.ext)}`
      let name = `${stem}${a.ext}`
      for (let i = 2; fs.existsSync(path.join(e.p.documents, name)); i++) name = `${stem}-${i}${a.ext}`
      const target = path.resolve(e.p.documents, name)
      if (path.dirname(target) !== path.resolve(e.p.documents)) throw new Error(`Qonto attachment ${id}: file name ${name} points outside documents/`)
      writeAtomic(target, a.bytes)
      known.set(hash, name)
      state.seen[id] = { at, file: `documents/${name}`, sha256: hash, status: "saved" }
      out.saved.push(`documents/${name}`)
    } catch (err) {
      const raw = typeof err?.message === "string" ? err.message : String(err)
      const msg = raw.startsWith("Qonto attachment") ? raw : `Qonto attachment ${id}: ${raw}`
      out.errors.push(`${msg}; not saved, the next run tries it again`)
    }
  }
  writeAtomic(stateFile, JSON.stringify(state, null, 1) + "\n")
  return out
}
