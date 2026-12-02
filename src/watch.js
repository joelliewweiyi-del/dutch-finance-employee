// The watch list. Silence is the normal result: a message only when something needs a person.
import { quarterRange, computeReturn } from "./btw.js"
import { formatEUR } from "./money.js"
import { namesItself } from "./agent/check.js"

const DAY = 86400000

export function quarterOf(date) {
  const y = date.slice(0, 4)
  const q = Math.ceil(Number(date.slice(5, 7)) / 3)
  return `${y}-Q${q}`
}

export function nextQuarter(q) {
  const [y, n] = q.split("-Q").map(Number)
  return n === 4 ? `${y + 1}-Q1` : `${y}-Q${n + 1}`
}

export function previousQuarter(q) {
  const [y, n] = q.split("-Q").map(Number)
  return n === 1 ? `${y - 1}-Q4` : `${y}-Q${n - 1}`
}

function daysBetween(a, b) {
  return Math.round((Date.parse(b) - Date.parse(a)) / DAY)
}

/**
 * The day up to which the bank data is complete. Per account: the end of the last imported
 * statement period or fetch (config.coverage), or else its last line. Over all accounts: the
 * earliest of those, because one stale account makes the whole picture incomplete.
 */
export function bankCoveredUntil(config, bank) {
  const until = new Map()
  for (const l of bank) if (!until.has(l.account) || l.date > until.get(l.account)) until.set(l.account, l.date)
  for (const [acc, d] of Object.entries(config.coverage || {})) if (!until.has(acc) || d > until.get(acc)) until.set(acc, d)
  for (const a of config.accounts || []) {
    const iban = typeof a === "string" ? a : a.iban
    if (iban && !until.has(iban)) return ""
  }
  return until.size ? [...until.values()].reduce((m, d) => (d < m ? d : m)) : ""
}

/**
 * Returns a list of { level, text }. `level` is "act" for something with a deadline or money at
 * stake, "info" for housekeeping. `today` is YYYY-MM-DD.
 */
export function watch({ config, bank, bookings, pending = [] }, today, { missingAfterDays = 7, warnDays = 14 } = {}) {
  const out = []
  const name = config.name

  // A quarter that is filed is history: its missing receipts are in its report, not in the daily mail.
  const filedQuarters = config.filed || {}
  const late = bank.filter(
    (l) => l.match_status === "missing" && daysBetween(l.date, today) >= missingAfterDays && !filedQuarters[quarterOf(l.date)],
  )
  if (late.length) {
    const top = late
      .slice()
      .sort((a, b) => Math.abs(b.amount_cents) - Math.abs(a.amount_cents))
      .slice(0, 5)
      .map((l) => `${l.date} ${l.counterparty} ${formatEUR(l.amount_cents)}`)
    out.push({ level: "info", text: `${name}: ${late.length} bank line(s) older than ${missingAfterDays} days have no document. Largest: ${top.join("; ")}` })
  }

  const unclassified = bookings.filter((b) => b.status === "unclassified")
  if (unclassified.length) {
    const names = [...new Set(unclassified.map((b) => b.counterparty))].slice(0, 8)
    out.push({ level: "info", text: `${name}: ${unclassified.length} booking(s) need a BTW type. Counterparties: ${names.join(", ")}` })
  }

  // The buyer's name read as the supplier's: matching, subscriptions and the P&L per party cannot use these.
  const self = bookings.filter((b) => namesItself(b.counterparty, name))
  if (self.length)
    out.push({ level: "info", text: `${name}: ${self.length} booking(s) name ${name} itself as the counterparty; the other party was misread. First: ${self.slice(0, 3).map((b) => `${b.date} ${b.description || b.counterparty} ${formatEUR(b.total_cents)}`).join("; ")}` })

  // Only claim "unpaid" when the bank data reaches past the due date; without it we cannot know.
  const bankUntil = bankCoveredUntil(config, bank)
  for (const b of bookings) {
    if (b.direction !== "income" || !b.due_date || b.due_date >= today || bankUntil < b.due_date) continue
    const paid = bank.some((l) => l.booking_id === b.id)
    if (!paid) out.push({ level: "act", text: `${name}: invoice ${b.invoice_number || b.description} to ${b.counterparty} (${formatEUR(b.total_cents)}) was due ${b.due_date} and is not paid` })
  }

  // Every quarter since the start (or the first booking) that has ended and is not filed.
  const filed = config.filed || {}
  const first = config.start || [...bookings, ...bank].reduce((m, x) => (x.date && (!m || x.date < m) ? x.date : m), "")
  const quarters = []
  if (first) for (let q = quarterOf(first); quarterRange(q).from <= today; q = nextQuarter(q)) quarters.push(q)
  for (const q of quarters) {
    const { from, to, due } = quarterRange(q)
    if (config.start && to < config.start) continue
    if (filed[q] || today <= to) continue
    const left = daysBetween(today, due)
    if (left > warnDays) continue
    const ret = computeReturn(bookings, { from, to }, { bank, pending })
    const owed = ret["5c"] > 0 ? `to pay ${formatEUR(ret["5c"])}` : `to reclaim ${formatEUR(-ret["5c"])}`
    const gap = bankUntil < to ? `, bank data stops on ${bankUntil || "(none yet)"}` : ""
    const noDoc = ret.no_document.count ? `, ${ret.no_document.count} payment(s) without a document` : ""
    const state = (ret.final && !gap ? "ready to file" : `${ret.issues.length} open item(s)${gap}`) + noDoc
    out.push({ level: "act", text: `${name}: BTW return ${q} is due ${due} (${left < 0 ? `${-left} days late` : `${left} days`}), ${state}, ${owed}` })
  }

  const latest = new Map()
  const later = (a, b) => a.date > b.date || (a.date === b.date && (a.seq ?? -1) > (b.seq ?? -1))
  for (const l of bank) if (l.balance_after_cents != null && (!latest.has(l.account) || later(l, latest.get(l.account)))) latest.set(l.account, l)
  if (latest.size) {
    const balance = [...latest.values()].reduce((s, l) => s + l.balance_after_cents, 0)
    const { from, to } = quarterRange(quarterOf(today))
    const owedNow = computeReturn(bookings, { from, to })["5c"]
    if (owedNow > 0 && balance < owedNow)
      out.push({ level: "act", text: `${name}: bank balance ${formatEUR(balance)} is lower than the BTW owed so far this quarter (${formatEUR(owedNow)})` })
  }
  return out
}
