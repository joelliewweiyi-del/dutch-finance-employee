// Payables: what to pay, what is late, and money that left twice.
//
// A possible double payment is two or more debits to one counterparty with the same amount to
// the cent, within `window_days` (default 3), where fewer invoices are matched than payments.
// Two payments that each match their own invoice are two invoices, not a double payment.
import { days, eur, partyKey, partyName, table, isPaid, md } from "./util.js"

export function findDoublePayments(bank, { windowDays = 3 } = {}) {
  const groups = new Map()
  for (const l of bank) {
    if (l.amount_cents >= 0) continue
    const k = `${partyKey(l.counterparty)}|${l.amount_cents}`
    if (!groups.has(k)) groups.set(k, [])
    groups.get(k).push(l)
  }
  const out = []
  for (const lines of groups.values()) {
    if (lines.length < 2) continue
    lines.sort((a, b) => (a.date < b.date ? -1 : a.date > b.date ? 1 : (a.seq ?? 0) - (b.seq ?? 0)))
    // Chain lines that fall within the window of the previous one.
    let run = [lines[0]]
    const flush = () => {
      if (run.length < 2) return
      const invoices = new Set(run.map((l) => l.booking_id).filter(Boolean))
      if (invoices.size >= run.length) return
      out.push({
        counterparty: partyName(run[0].counterparty),
        amount_cents: -run[0].amount_cents,
        dates: run.map((l) => l.date),
        ids: run.map((l) => l.id),
        extra_cents: -run[0].amount_cents * (run.length - Math.max(invoices.size, 1)),
      })
    }
    for (const l of lines.slice(1)) {
      if (days(run[run.length - 1].date, l.date) <= windowDays) run.push(l)
      else {
        flush()
        run = [l]
      }
    }
    flush()
  }
  return out.sort((a, b) => b.extra_cents - a.extra_cents)
}

export default {
  name: "payables",
  title: "Payables",
  run(e, today, { coveredUntil, settings }) {
    const name = e.config.name
    const doubles = findDoublePayments(e.bank, { windowDays: settings.window_days ?? 3 })
    // Bills with a due date that no bank line pays yet. Only judged where the bank data reaches.
    const open = e.bookings
      .filter((b) => b.direction === "expense" && b.due_date && !isPaid(e.bank, b))
      .map((b) => ({ ...b, days_left: days(today, b.due_date) }))
      .sort((a, b) => a.days_left - b.days_left)
    // Late only as far as the bank data reaches: a bill paid after the data stops looks open.
    const late = open.filter((b) => b.days_left < 0 && coveredUntil >= b.due_date)
    const soon = open.filter((b) => b.days_left >= 0 && b.days_left <= 7)
    const ids = (list) => list.map((b) => b.id).sort().join("+")

    const messages = doubles.map((d) => ({
      level: "act",
      key: `payables:double:${d.ids.join("+")}`,
      text: `${name}: ${d.counterparty} was paid ${eur(d.amount_cents)} ${d.ids.length} times (${d.dates.join(", ")}). If that is one invoice, ask for ${eur(d.extra_cents)} back`,
    }))
    if (late.length) messages.push({ level: "act", key: `payables:late:${ids(late)}`, text: `${name}: ${late.length} bill(s) past their due date and not paid by ${coveredUntil}, where the bank data ends: ${late.slice(0, 3).map((b) => `${b.counterparty} ${eur(b.total_cents)} (due ${b.due_date})`).join("; ")}` })
    if (soon.length) messages.push({ level: "info", key: `payables:soon:${ids(soon)}`, text: `${name}: ${soon.length} bill(s) due within a week, together ${eur(soon.reduce((t, b) => t + b.total_cents, 0))}` })

    const markdown = [
      `# Payables, ${md(name)}`,
      "",
      "## Possible double payments",
      "",
      doubles.length
        ? table(["Counterparty", "Amount", "Times", "Dates", "Back if one invoice"], doubles.map((d) => [d.counterparty, eur(d.amount_cents), d.ids.length, d.dates.join(", "), eur(d.extra_cents)]))
        : "None found.",
      "",
      "Check each against the invoices. When a pair is two real invoices, dismiss it: `fm dismiss <company> <key>` with the key from the message.",
      "",
      "## Bills to pay",
      "",
      open.length ? table(["Due", "Counterparty", "Invoice", "Amount", "Status"], open.map((b) => [b.due_date, b.counterparty, b.invoice_number, eur(b.total_cents), b.days_left >= 0 ? `in ${b.days_left} days` : coveredUntil >= b.due_date ? `not paid by ${coveredUntil}` : `due ${b.due_date}; bank data stops ${coveredUntil || "(none)"}`])) : "No open bills with a due date.",
    ].join("\n")
    return { messages, markdown, data: { doubles, double_cents: doubles.reduce((t, d) => t + d.extra_cents, 0), open_cents: open.reduce((t, b) => t + b.total_cents, 0), open } }
  },
}
