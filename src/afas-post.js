// Posting to AFAS with a log of what it accepted: the ledger is rebuilt every run, so a changed entry goes as a reversal plus the new version (finance-agent.md Pilot step 3, 3 Dec 2026).
import fs from "node:fs"
import path from "node:path"
import crypto from "node:crypto"
import { LIMITS, entryLines, payloadBody, postable, requireUnit } from "./afas.js"

export const logPath = (e) => path.join(e.p.dir, "afas", "posted.json")

export function readLog(file) {
  if (!fs.existsSync(file)) return { unit: null, entries: {}, versions: {}, pending: null, history: [] }
  return { versions: {}, pending: null, ...JSON.parse(fs.readFileSync(file, "utf8")) }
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

function item(kind, { id, journal, date, lines, voucher, version, hash }, afas) {
  const on = bookingDate(date, afas.closed_through)
  const ls = lines.map((f) => ({ ...f, BpNr: voucher, EnDa: on }))
  return { kind, id, journal, date, on, voucher, version, hash, lines: ls, body: payloadBody({ journal, date: on, entries: [ls] }, afas) }
}

/** The same lines with debit and credit swapped, under the voucher R + the reversed one. */
const reversalOf = (id, p, afas) => item("reversal", { id, journal: p.journal, date: p.date, voucher: `R${p.voucher}`, version: p.version, lines: p.lines.map((f) => ({ ...f, Ds: `Correctie: ${f.Ds}`.slice(0, LIMITS.Ds), AmDe: f.AmCr, AmCr: f.AmDe })) }, afas)

/** What to send so AFAS holds the ledger through month `to`; an untyped month waits, as AFAS's return comes from VAT codes (spec 3 Dec 2026). */
export function planPostings(j, afas, log, { to }) {
  requireUnit(afas)
  if (log.unit !== null && log.unit !== afas.unit) throw new Error(`the posting log is for AFAS administration ${log.unit}, entity.json says ${afas.unit}. A new administration needs its own log: move afas/posted.json away first.`)
  const end = `${to}-31`
  const items = []
  const wanted = new Set()
  let unchanged = 0
  for (const x of postable(j.entries, afas)) {
    if (x.date > end) continue
    wanted.add(x.id)
    const own = new Set()
    const lines = entryLines(x, afas, own)
    const hash = hashOf(x.journal, x.date, lines)
    const p = log.entries[x.id]
    if (p && p.hash === hash) {
      unchanged++
      continue
    }
    const rev = p ? reversalOf(x.id, p, afas) : null
    // A version number is never reused: AFAS keeps every voucher it booked, reversed or not.
    const version = (log.versions?.[x.id] ?? 0) + 1
    const voucher = voucherOf(x.id, version)
    if (`R${voucher}`.length > LIMITS.BpNr) own.add(`entry ${x.id} is too long for an AFAS voucher number (BpNr, ${LIMITS.BpNr} characters) with its version and reversal mark`)
    const fresh = { ...item("new", { id: x.id, journal: x.journal, date: x.date, lines, version, voucher, hash }, afas), problems: [...own] }
    // A reversal and its new version are one pair: sorted at the earlier month, reversal first, and they wait together (third critic, 3 Dec 2026).
    const group = rev && rev.on < fresh.on ? rev.on.slice(0, 7) : fresh.on.slice(0, 7)
    if (rev) items.push({ ...rev, group })
    items.push({ ...fresh, group })
  }
  for (const [id, p] of Object.entries(log.entries)) if (!wanted.has(id) && p.date <= end) {
    const rev = reversalOf(id, p, afas)
    items.push({ ...rev, gone: true, group: rev.on.slice(0, 7) })
  }
  // A month's reversals go first, then its new versions.
  items.sort((a, b) => a.group.localeCompare(b.group) || (a.kind === "reversal" ? 0 : 1) - (b.kind === "reversal" ? 0 : 1) || a.date.localeCompare(b.date) || a.id.localeCompare(b.id))
  const untyped = new Set(j.flags.filter((f) => f.key.startsWith("type:")).map((f) => f.key.slice(5)))
  const firstBlocked = items.filter((i) => i.kind === "new" && untyped.has(i.id)).map((i) => i.group).sort()[0]
  const waiting = firstBlocked ? items.filter((i) => i.group >= firstBlocked) : []
  // Only what goes can block the send: a waiting entry's missing code is its own month's problem (second critic, 3 Dec 2026).
  const going = items.filter((i) => !waiting.includes(i))
  const problems = new Set(going.flatMap((i) => i.problems || []))
  return {
    items: going,
    unchanged,
    waiting: firstBlocked ? { from: firstBlocked, count: waiting.length, untyped: j.flags.filter((f) => f.key.startsWith("type:") && waiting.some((w) => w.id === f.key.slice(5))).map((f) => f.text) } : null,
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
  if (it.kind === "new") log.entries[it.id] = { version: it.version, voucher: it.voucher, hash: it.hash, journal: it.journal, date: it.date, on: it.on, lines: it.lines, afas_entry: afasEntry, posted_at: at }
  else if (log.entries[it.id]?.voucher === it.voucher.slice(1)) delete log.entries[it.id]
  log.history.push({ at, kind: it.kind, id: it.id, voucher: it.voucher, afas_entry: afasEntry })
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
    log.pending = { kind: it.kind, id: it.id, voucher: it.voucher, version: it.version, hash: it.hash, journal: it.journal, date: it.date, on: it.on, lines: it.lines }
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
