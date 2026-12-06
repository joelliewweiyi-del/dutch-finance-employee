// Posting to AFAS with a log of what it accepted: the ledger is rebuilt every run, so a changed entry goes as a reversal plus the new version (finance-agent.md Pilot step 3, 3 Dec 2026).
import fs from "node:fs"
import path from "node:path"
import crypto from "node:crypto"
import { LIMITS, entryLines, inSubledger, invoiceIdOf, payloadBody, postable, requireSubledger, requireUnit } from "./afas.js"

export const logPath = (e) => path.join(e.p.dir, "afas", "posted.json")

export function readLog(file) {
  if (!fs.existsSync(file)) return { unit: null, entries: {}, versions: {}, pending: null, pending_attachment: null, history: [] }
  return { versions: {}, pending: null, pending_attachment: null, ...JSON.parse(fs.readFileSync(file, "utf8")) }
}

export function writeLog(file, log) {
  fs.mkdirSync(path.dirname(file), { recursive: true })
  const tmp = `${file}.tmp`
  fs.writeFileSync(tmp, JSON.stringify(log, null, 1) + "\n")
  fs.renameSync(tmp, file)
}

// Text and dates the agent rewrites do not make an entry new; amounts, accounts and codes do (critic, 3 Dec 2026).
const hashOf = (journal, date, lines) => crypto.createHash("sha256").update(JSON.stringify({ journal, date, lines: lines.map(({ Ds, BpNr, EnDa, ...rest }) => rest) })).digest("hex").slice(0, 16)

const voucherOf = (id, version) => (version > 1 ? `${id}~${version}` : id)

/** A voucher number the engine makes: its own ids, versioned or reversed; AFAS lines with one are ours, log or no log (second critic, 3 Dec 2026). */
export const looksOurs = (voucher) => /^R?(bk_[0-9a-f]{16}|bank_[0-9a-f]{16}|d\d{6}-[0-9a-f]{16}|btw-\d{4}-Q[1-4]|opening)(~\d+)?$/.test(String(voucher ?? ""))

const nextMonth = (ym) => {
  const [y, m] = ym.split("-").map(Number)
  return m === 12 ? `${y + 1}-01` : `${y}-${String(m + 1).padStart(2, "0")}`
}

/** The date AFAS books on: the entry's own, or the first day after the periods AFAS has closed. */
const bookingDate = (date, closedThrough) => (closedThrough && date.slice(0, 7) <= closedThrough ? `${nextMonth(closedThrough)}-01` : date)

function item(kind, { id, journal, date, lines, voucher, version, hash, invoice_id = null }, afas) {
  const on = bookingDate(date, afas.closed_through)
  const ls = lines.map((f) => ({ ...f, BpNr: voucher, EnDa: on }))
  return { kind, id, journal, date, on, voucher, version, hash, invoice_id, lines: ls, body: payloadBody({ journal, date: on, entries: [ls] }, afas) }
}

/** The same lines with debit and credit swapped, under the voucher R + the reversed one; its InId stays, so the reversed invoice's open item nets to zero. */
const reversalOf = (id, p, afas) => item("reversal", { id, journal: p.journal, date: p.date, voucher: `R${p.voucher}`, version: p.version, invoice_id: p.invoice_id || null, lines: p.lines.map((f) => ({ ...f, Ds: `Correctie: ${f.Ds}`.slice(0, LIMITS.Ds), AmDe: f.AmCr, AmCr: f.AmDe })) }, afas)

/** What to send so AFAS holds the ledger through month `to`; an untyped month waits, as AFAS's return comes from VAT codes (spec 3 Dec 2026). */
export function planPostings(j, afas, log, { to }) {
  requireUnit(afas)
  requireSubledger(afas)
  if (log.unit !== null && log.unit !== afas.unit) throw new Error(`the posting log is for AFAS administration ${log.unit}, entity.json says ${afas.unit}. A new administration needs its own log: move afas/posted.json away first.`)
  const end = `${to}-31`
  const items = []
  let unchanged = 0
  const entries = postable(j.entries, afas).filter((x) => x.date <= end)
  const wanted = new Set(entries.map((x) => x.id))
  // The invoice number each purchase has at the creditor; a payment's line names it, so purchases are planned first.
  const active = new Map(Object.entries(log.entries).filter(([, p]) => p.invoice_id).map(([id, p]) => [id, p.invoice_id]))
  const plan = (x) => {
    const sub = inSubledger(x, afas)
    const linesOf = (invoiceId, own) => entryLines(x, afas, own, { invoiceId, invoiceOf: (id) => active.get(id) || null })
    const p = log.entries[x.id]
    // Unchanged: the same lines under the invoice number it was posted with.
    if (p && p.hash === hashOf(x.journal, x.date, linesOf(sub ? p.invoice_id || invoiceIdOf(x.id, p.version) : null, new Set()))) {
      unchanged++
      return
    }
    const rev = p ? reversalOf(x.id, p, afas) : null
    // A version number is never reused: AFAS keeps every voucher it booked, reversed or not.
    const version = (log.versions?.[x.id] ?? 0) + 1
    const voucher = voucherOf(x.id, version)
    const invoiceId = sub ? invoiceIdOf(x.id, version) : null
    const own = new Set()
    const lines = linesOf(invoiceId, own)
    const hash = hashOf(x.journal, x.date, lines)
    if (`R${voucher}`.length > LIMITS.BpNr) own.add(`entry ${x.id} is too long for an AFAS voucher number (BpNr, ${LIMITS.BpNr} characters) with its version and reversal mark`)
    const fresh = { ...item("new", { id: x.id, journal: x.journal, date: x.date, lines, version, voucher, hash, invoice_id: invoiceId }, afas), problems: [...own] }
    // A reversal and its new version are one pair: sorted at the new version's month, reversal first, and they wait together (third critic, 3 Dec 2026).
    const group = fresh.on.slice(0, 7)
    if (rev) items.push({ ...rev, group })
    items.push({ ...fresh, group })
  }
  for (const x of entries.filter((x) => x.journal !== "bank")) plan(x)
  for (const [id, p] of Object.entries(log.entries)) if (!wanted.has(id) && p.date <= end) {
    const rev = reversalOf(id, p, afas)
    items.push({ ...rev, gone: true, group: rev.on.slice(0, 7) })
  }
  // Only purchases have no BTW type, so what waits is known before the payments are planned.
  const untyped = new Set(j.flags.filter((f) => f.key.startsWith("type:")).map((f) => f.key.slice(5)))
  const firstBlocked = items.filter((i) => i.kind === "new" && untyped.has(i.id)).map((i) => i.group).sort()[0]
  const waits = (i) => Boolean(firstBlocked) && i.group >= firstBlocked
  // A payment names only an invoice AFAS holds before it: a waiting purchase keeps its posted number, or none (then the payment books on 1600 until it goes).
  for (const i of items.filter((i) => !waits(i))) {
    if (i.kind === "new" && i.invoice_id) active.set(i.id, i.invoice_id)
    else if (i.kind === "new" || i.gone) active.delete(i.id)
  }
  for (const x of entries.filter((x) => x.journal === "bank")) plan(x)
  // Two entries must never share an invoice number at the creditor: AFAS would merge their open items.
  const owner = new Map()
  const numbered = [...Object.entries(log.entries).map(([id, p]) => [p.invoice_id, id]), ...log.history.map((h) => [h.invoice_id, h.id]), ...items.map((i) => [i.invoice_id, i.id])]
  for (const [inv, id] of numbered.filter(([inv]) => inv)) {
    if (owner.has(inv) && owner.get(inv) !== id) throw new Error(`entries ${owner.get(inv)} and ${id} get the same AFAS invoice number ${inv}. Nothing is planned: ask for invoiceIdOf in src/afas.js to take more of the hash before posting.`)
    owner.set(inv, id)
  }
  if (afas.creditor) {
    // A month's reversals go first, then its new versions; purchases before payments, and a payment after the purchase whose invoice it names, even one a month later: AFAS must hold that InId first. Its booking date stays its own.
    const created = new Map(items.filter((i) => i.kind === "new" && i.invoice_id).map((i) => [i.invoice_id, i.group]))
    const after = new Map(items.map((i) => [i, i.journal === "bank" && i.kind === "new" ? i.lines.map((l) => created.get(l.InId)).filter(Boolean).reduce((a, g) => (g > a ? g : a), i.group) : i.group]))
    const rank = (i) => (i.kind === "reversal" ? 0 : 2) + (i.journal === "bank" ? 1 : 0)
    items.sort((a, b) => after.get(a).localeCompare(after.get(b)) || rank(a) - rank(b) || a.date.localeCompare(b.date) || a.id.localeCompare(b.id))
  } else items.sort((a, b) => a.group.localeCompare(b.group) || (a.kind === "reversal" ? 0 : 1) - (b.kind === "reversal" ? 0 : 1) || a.date.localeCompare(b.date) || a.id.localeCompare(b.id))
  const waiting = items.filter(waits)
  // Only what goes can block the send: a waiting entry's missing code is its own month's problem (second critic, 3 Dec 2026).
  const going = items.filter((i) => !waits(i))
  const problems = new Set(going.flatMap((i) => i.problems || []))
  return {
    items: going,
    unchanged,
    waiting: firstBlocked ? { from: firstBlocked, count: waiting.length, ids: [...new Set(waiting.map((w) => w.id))], untyped: j.flags.filter((f) => f.key.startsWith("type:") && waiting.some((w) => w.id === f.key.slice(5))).map((f) => f.text) } : null,
    problems: [...problems].sort(),
  }
}

/** The voucher numbers AFAS holds for the administration: the only way to know what a lost answer did. */
export async function vouchersInAfas(client, unit) {
  const rows = await client.rows("Profit_Transactions_Allocated", { UnitId: unit }, { orderBy: ["EntryNo", "SeqNo"] })
  return new Set(rows.map((r) => String(r.VoucherNo ?? "")))
}

function apply(log, it, afasEntry, at) {
  if (it.kind === "new") log.versions = { ...(log.versions || {}), [it.id]: it.version }
  const inv = it.invoice_id ? { invoice_id: it.invoice_id } : {}
  if (it.kind === "new") log.entries[it.id] = { version: it.version, voucher: it.voucher, hash: it.hash, journal: it.journal, date: it.date, on: it.on, ...inv, lines: it.lines, afas_entry: afasEntry, posted_at: at }
  else delete log.entries[it.id]
  log.history.push({ at, kind: it.kind, id: it.id, voucher: it.voucher, ...inv, afas_entry: afasEntry })
}

/** A call whose answer was lost is settled by what AFAS holds, before anything else is planned. */
export function settlePending(log, held, now = () => new Date().toISOString()) {
  if (!log.pending) return null
  const it = log.pending
  const booked = held.has(it.voucher)
  if (booked) apply(log, it, null, now())
  log.pending = null
  return { voucher: it.voucher, booked }
}

/** One call per entry, as AFAS answers one entry number per call; a pending mark before each call keeps a lost answer from posting twice (critic, 3 Dec 2026). */
export async function sendPlan(plan, { client, file, log, unit, held, now = () => new Date().toISOString() }) {
  if (plan.problems.length) throw new Error(`nothing sent: ${plan.problems.join("; ")}`)
  if (log.pending) throw new Error(`the call for voucher ${log.pending.voucher} has no answer yet: settle it against AFAS first (fm afas post --send does)`)
  const logged = new Set([...Object.values(log.entries).map((p) => p.voucher), ...log.history.map((h) => h.voucher)])
  const strange = [...new Set([...plan.items.map((i) => i.voucher).filter((v) => held.has(v)), ...[...held].filter((v) => looksOurs(v) && !logged.has(v))])]
  if (strange.length) throw new Error(`nothing sent: AFAS already holds voucher(s) ${strange.slice(0, 5).join(", ")} that the log does not. The log afas/posted.json is missing or old: restore it from git, then run again; fm afas check shows what AFAS holds.`)
  const sent = []
  log.unit = unit
  for (const it of plan.items) {
    log.pending = { kind: it.kind, id: it.id, voucher: it.voucher, version: it.version, hash: it.hash, journal: it.journal, date: it.date, on: it.on, invoice_id: it.invoice_id, lines: it.lines }
    writeLog(file, log)
    let res
    try {
      res = await client.post("FiEntries", it.body)
    } catch (err) {
      if (err.refused) {
        log.pending = null
        writeLog(file, log)
        return { sent, failed: { item: it, error: err.message, unknown: false } }
      }
      return { sent, failed: { item: it, error: `${err.message}. No answer from AFAS: whether it booked voucher ${it.voucher} is unknown; the next --send looks it up in AFAS before anything else`, unknown: true } }
    }
    const afasEntry = res?.results?.FiEntryPar?.EnNo ?? null
    log.pending = null
    apply(log, it, afasEntry, now())
    writeLog(file, log)
    sent.push({ kind: it.kind, id: it.id, voucher: it.voucher, afas_entry: afasEntry })
  }
  return { sent, failed: null }
}
