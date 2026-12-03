// Posting to AFAS with a log of what it accepted: the ledger is rebuilt every run, so a changed entry goes as a reversal plus the new version (finance-agent.md Pilot step 3, 3 Dec 2026).
import fs from "node:fs"
import path from "node:path"
import crypto from "node:crypto"
import { LIMITS, entryLines, payloadBody, postable, requireUnit } from "./afas.js"

export const logPath = (e) => path.join(e.p.dir, "afas", "posted.json")

export function readLog(file) {
  if (!fs.existsSync(file)) return { unit: null, entries: {}, history: [] }
  return JSON.parse(fs.readFileSync(file, "utf8"))
}

function writeLog(file, log) {
  fs.mkdirSync(path.dirname(file), { recursive: true })
  const tmp = `${file}.tmp`
  fs.writeFileSync(tmp, JSON.stringify(log, null, 1) + "\n")
  fs.renameSync(tmp, file)
}

const hashOf = (journal, lines) => crypto.createHash("sha256").update(JSON.stringify({ journal, lines })).digest("hex").slice(0, 16)

/** The same lines with debit and credit swapped, under their own voucher number. */
function reversed(posted) {
  return posted.lines.map((f) => ({
    ...f,
    BpNr: `R${f.BpNr}`.slice(0, LIMITS.BpNr),
    Ds: `Correctie: ${f.Ds}`.slice(0, LIMITS.Ds),
    AmDe: f.AmCr,
    AmCr: f.AmDe,
  }))
}

/** What to send so AFAS holds the ledger through month `to`; an untyped month waits, as AFAS's return comes from VAT codes (spec 3 Dec 2026). */
export function planPostings(j, afas, log, { to, from = "" }) {
  requireUnit(afas)
  if (log.unit !== null && log.unit !== afas.unit) throw new Error(`the posting log is for AFAS administration ${log.unit}, entity.json says ${afas.unit}. A new administration needs its own log: move afas/posted.json away first.`)
  const end = `${to}-31`
  const problems = new Set()
  const wanted = new Map()
  for (const x of postable(j.entries, afas)) {
    if (x.date > end || x.date < from) continue
    const lines = entryLines(x, afas, problems)
    wanted.set(x.id, { id: x.id, journal: x.journal, date: x.date, lines, hash: hashOf(x.journal, lines) })
  }
  const items = []
  let unchanged = 0
  for (const w of wanted.values()) {
    const p = log.entries[w.id]
    if (p && p.hash === w.hash) unchanged++
    else {
      if (p) items.push({ kind: "reversal", id: w.id, journal: p.journal, date: p.date, lines: reversed(p) })
      items.push({ kind: "new", ...w })
    }
  }
  for (const [id, p] of Object.entries(log.entries)) if (!wanted.has(id) && p.date <= end && p.date >= from) items.push({ kind: "reversal", id, journal: p.journal, date: p.date, lines: reversed(p), gone: true })
  // A reversal goes in the period of what it reverses, before the new version.
  items.sort((a, b) => a.date.slice(0, 7).localeCompare(b.date.slice(0, 7)) || (a.kind === "reversal" ? 0 : 1) - (b.kind === "reversal" ? 0 : 1) || a.date.localeCompare(b.date) || a.id.localeCompare(b.id))
  const untyped = j.flags.filter((f) => f.key.startsWith("type:")).map((f) => f.key.slice(5))
  const firstBlocked = items.filter((i) => i.kind === "new" && untyped.includes(i.id)).map((i) => i.date.slice(0, 7)).sort()[0]
  const waiting = firstBlocked ? items.filter((i) => i.date.slice(0, 7) >= firstBlocked) : []
  return {
    items: items.filter((i) => !waiting.includes(i)).map((i) => ({ ...i, body: payloadBody({ journal: i.journal, date: i.date, entries: [i.lines] }, afas) })),
    unchanged,
    waiting: firstBlocked ? { from: firstBlocked, count: waiting.length, untyped: j.flags.filter((f) => f.key.startsWith("type:") && waiting.some((w) => w.id === f.key.slice(5))).map((f) => f.text) } : null,
    problems: [...problems].sort(),
  }
}

/** One call per entry, as AFAS answers one entry number per call; the log is written after each accepted call (spec 3 Dec 2026). */
export async function sendPlan(plan, { client, file, log, unit, now = () => new Date().toISOString() }) {
  if (plan.problems.length) throw new Error(`nothing sent: ${plan.problems.join("; ")}`)
  const sent = []
  log.unit = unit
  for (const item of plan.items) {
    let res
    try {
      res = await client.post("FiEntries", item.body)
    } catch (err) {
      return { sent, failed: { item, error: err.message } }
    }
    const afasEntry = res?.results?.FiEntryPar?.EnNo ?? null
    if (item.kind === "new") log.entries[item.id] = { hash: item.hash, journal: item.journal, date: item.date, lines: item.lines, afas_entry: afasEntry, posted_at: now() }
    else delete log.entries[item.id]
    log.history.push({ at: now(), kind: item.kind, id: item.id, voucher: item.lines[0]?.BpNr, afas_entry: afasEntry })
    writeLog(file, log)
    sent.push({ kind: item.kind, id: item.id, afas_entry: afasEntry })
  }
  return { sent, failed: null }
}
