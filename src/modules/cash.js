// Cash: the balance now, and what is expected to come in and go out in the next 30, 60 and 90
// days. Built from what the books know: open sales invoices, open bills, subscriptions and the
// BTW returns still to pay. Anything else (salaries, one-off costs) is not in it, so read it as
// "at least this much goes out".
import { quarterRange, computeReturn } from "../btw.js"
import { toForm } from "../form.js"
import { quarterOf, nextQuarter } from "../watch.js"
import { findSubscriptions } from "./subscriptions.js"
import { claimOf, claimPayout } from "./claims.js"
import { days, addDays, eur, table, isPaid, partyKey } from "./util.js"

/**
 * The latest known balance per account, from the bank lines. Null when no line carries one.
 * `partial` lists accounts without a balance: then the total is not the company's cash.
 */
export function balanceNow(bank, config = {}) {
  const latest = new Map()
  const later = (a, b) => a.date > b.date || (a.date === b.date && (a.seq ?? -1) > (b.seq ?? -1))
  for (const l of bank) if (l.balance_after_cents != null && (!latest.has(l.account) || later(l, latest.get(l.account)))) latest.set(l.account, l)
  if (!latest.size) return null
  const all = new Set([...bank.map((l) => l.account), ...(config.accounts || []).map((a) => (typeof a === "string" ? a : a.iban)).filter(Boolean)])
  const partial = [...all].filter((a) => !latest.has(a))
  return { cents: [...latest.values()].reduce((t, l) => t + l.balance_after_cents, 0), accounts: [...latest.values()].map((l) => ({ account: l.account, date: l.date, cents: l.balance_after_cents })), partial }
}

/**
 * The bank line that pays this BTW to the Belastingdienst, within a euro of one of `amounts`
 * (the cents, and the form's whole euros: each rubriek rounds, so the two can differ by more
 * than a euro), after the quarter ended. `used` holds lines already given to an earlier quarter: one payment
 * settles one return.
 */
function btwPayment(bank, amounts, quarterEnd, used) {
  return bank.find((l) => !used.has(l.id) && l.amount_cents < 0 && l.date > quarterEnd && /belastingdienst/i.test(l.counterparty || "") && amounts.some((a) => Math.abs(-l.amount_cents - a) <= 100))
}

/** Every expected cash movement from today up to `until`, each { date, cents, what }. */
export function expectedFlows(e, today, until, coveredUntil = "") {
  const flows = []
  const pattern = e.config.modules?.claims?.claim_pattern
  // Paid privately: the company owes the person, not the supplier. Counted once, as a claim.
  const privately = (b) => b.direction === "expense" && (b.paid_by || claimOf(b, pattern))
  // Open bills, to leave out a subscription payment that a booked bill already covers.
  const bills = e.bookings.filter((b) => b.direction === "expense" && b.due_date && !isPaid(e.bank, b) && !privately(b))
  const billed = (party, cents, d) => bills.some((b) => partyKey(b.counterparty) === party && Math.abs(b.total_cents - cents) <= cents * 0.15 && Math.abs(days(b.due_date, d)) <= 10)
  for (const s of findSubscriptions(e.bank)) {
    const step = { weekly: 7, monthly: 30, quarterly: 91, yearly: 365 }[s.cadence]
    // Stopped only when it should have come within the bank data and did not; stale data is no stop.
    if (days(s.next, coveredUntil || today) > 10) continue
    for (let d = s.next; d <= until; d = addDays(d, step)) {
      if (d < today || billed(partyKey(s.counterparty), s.amount_cents, d)) continue
      flows.push({ date: d, cents: -s.amount_cents, what: `${s.counterparty} (${s.cadence})` })
    }
  }
  for (const b of e.bookings) {
    if (!b.due_date || isPaid(e.bank, b) || privately(b)) continue
    const date = b.due_date < today ? today : b.due_date
    if (date > until) continue
    if (b.direction === "expense") flows.push({ date, cents: -b.total_cents, what: `bill ${b.counterparty} ${b.invoice_number || ""}`.trim() })
    // A late sales invoice is not counted on: it may never come.
    else if (b.direction === "income" && b.due_date >= today) flows.push({ date, cents: b.total_cents, what: `invoice ${b.counterparty} ${b.invoice_number || ""}`.trim() })
  }
  // Money owed to people who paid privately: what is left on a claim, or costs not yet on a claim.
  const owed = new Map()
  for (const b of e.bookings) {
    if (b.direction !== "expense") continue
    const id = claimOf(b, pattern)
    if (!id && !b.paid_by) continue
    const k = id || `paid privately by ${b.paid_by}`
    owed.set(k, (owed.get(k) || 0) + b.total_cents)
  }
  for (const [k, cents] of owed) {
    const isClaim = !k.startsWith("paid privately")
    const left = isClaim ? claimPayout(e.bank, k, cents).owed : cents
    if (left > 0) flows.push({ date: today, cents: -left, what: isClaim ? `claim ${k}${left < cents ? " (rest)" : ""}` : k })
  }
  const filed = e.config.filed || {}
  const first = e.config.start || e.bookings.reduce((m, b) => (!m || b.date < m ? b.date : m), "")
  if (first) {
    const used = new Set()
    for (let q = quarterOf(first); quarterRange(q).from <= today; q = nextQuarter(q)) {
      const { from, to, due } = quarterRange(q)
      if (due > until) continue
      const ret = computeReturn(e.bookings, { from, to })
      const owed = ret["5c"]
      // Filing is not paying: a filed return stays owed until the payment shows in the bank.
      // Bookings changed after filing move today's 5c away from what was filed and paid: the
      // payment also matches the filed form figure (a correction is a suppletie, not this payment).
      const filed5c = e.config.filed_figures?.[q]?.["5c"]
      const amounts = [owed, toForm(ret)["5c"] * 100, ...(Number.isInteger(filed5c) ? [filed5c * 100] : [])]
      const payment = owed > 0 ? btwPayment(e.bank, amounts, to, used) : null
      if (payment) used.add(payment.id)
      if (owed > 0 && !payment) flows.push({ date: due < today ? today : due, cents: -owed, what: `BTW ${q}${to >= today ? " (so far)" : filed[q] ? " (filed, not yet paid)" : ""}` })
    }
  }
  return flows.sort((a, b) => (a.date < b.date ? -1 : 1))
}

export default {
  name: "cash",
  title: "Cash",
  run(e, today, { coveredUntil }) {
    const balance = balanceNow(e.bank, e.config)
    const flows = expectedFlows(e, today, addDays(today, 90), coveredUntil)
    const horizon = (n) => flows.filter((f) => f.date <= addDays(today, n)).reduce((t, f) => t + f.cents, 0)
    const net = { 30: horizon(30), 60: horizon(60), 90: horizon(90) }
    // The lowest point within 30 days: a bill tomorrow and an invoice in three weeks can still run dry.
    let running = balance?.cents ?? 0
    let low = { cents: running, date: today }
    for (const f of flows.filter((x) => x.date <= addDays(today, 30))) {
      running += f.cents
      if (running < low.cents) low = { cents: running, date: f.date }
    }
    // A balance from weeks ago says nothing about today: what happened since is not in the books.
    const asOf = balance ? balance.accounts.reduce((m, a) => (!m || a.date < m ? a.date : m), "") : ""
    const age = asOf ? days(asOf, today) : null
    const stale = age !== null && age > 14
    const messages = []
    // Only a complete, recent balance can run short; otherwise the report says why it cannot tell.
    if (balance && !balance.partial.length && !stale && low.cents < 0)
      messages.push({ level: "act", key: `cash:short:${low.date}`, text: `${e.config.name}: cash runs short on ${low.date}: balance ${eur(balance.cents)}, then ${eur(low.cents)} after the known payments` })
    const markdown = [
      `# Cash, ${e.config.name}`,
      "",
      balance ? `Balance: **${eur(balance.cents)}** (${balance.accounts.map((a) => `${a.account} on ${a.date}`).join(", ")}).${balance.partial.length ? ` Not included, no balance known: ${balance.partial.join(", ")}.` : ""}${stale ? ` That is ${age} days ago: the bank data stops there, so today's balance is unknown.` : ""}` : "Balance: unknown. The bank lines carry no balance; import a Qonto fetch or a CSV statement with a balance column.",
      "",
      table(["Next", "Known in and out", "Balance after"], [30, 60, 90].map((n) => [`${n} days`, eur(net[n]), balance && !stale ? eur(balance.cents + net[n]) : "unknown"])),
      "",
      "Only what the books know: open invoices, open bills, subscriptions and BTW. Salaries and one-off costs are not in it.",
      "",
      flows.length ? `## Expected\n\n${table(["Date", "What", "Amount"], flows.map((f) => [f.date, f.what, eur(f.cents)]))}` : "",
    ].join("\n")
    return { messages, markdown, data: { balance_cents: balance?.cents ?? null, balance_date: asOf || null, stale, partial: balance?.partial ?? [], low, net_cents: net, flows } }
  },
}
