// Duplicate bookings: one receipt booked twice, for example once by hand and once by another
// tool. A duplicate counts its BTW twice in the return, so it is money at stake.
//
// A possible duplicate is two or more bookings of one party, same direction and total to the
// cent, within `window_days` (default 3), where the bank shows fewer payments than bookings.
// A payment is a bank line matched to one of the bookings, or an unmatched line of the same
// party and amount near their dates. Two bookings each paid by its own bank line are two
// purchases. Two bookings of the same party with the same invoice number and total are always a
// duplicate; two different invoice numbers never are for sure. Where the bank data does not cover the dates,
// the report lists the pair and says it cannot tell.
import { days, addDays, eur, table, md } from "./util.js"
import { partyWord, sameParty } from "../agent/check.js"
import { quarterOf } from "../watch.js"

export function findDuplicateBookings(bookings, bank, { windowDays = 3, coveredUntil = "" } = {}) {
  const bankFrom = bank.reduce((m, l) => (!m || l.date < m ? l.date : m), "")
  const out = []
  // An invoice's copies (found by number below) stand for its first booking: a payment matched to
  // a copy pays that invoice.
  const repOf = new Map()
  const rep = (id) => repOf.get(id) || id
  const push = (run, why) => {
    const first = run[0]
    const from = run[0].date
    const to = run[run.length - 1].date
    // Payments: the bookings a bank line is matched to (an invoice paid in two parts is one), plus
    // unmatched lines of the same party and amount near their dates.
    const ids = new Set(run.map((b) => b.id))
    const paidBookings = new Set(bank.filter((l) => l.booking_id && ids.has(rep(l.booking_id))).map((l) => rep(l.booking_id)))
    const loose = bank.filter(
      (l) => !l.booking_id && Math.abs(l.amount_cents) === first.total_cents && (l.amount_cents < 0) === (first.direction === "expense") && sameParty(l.counterparty, first.counterparty) && days(from, l.date) >= -windowDays && days(to, l.date) <= windowDays,
    ).length
    const paid = paidBookings.size + loose
    const numbers = new Set(run.map((b) => String(b.invoice_number || "").trim().toLowerCase()).filter(Boolean))
    const twoInvoices = why === "window" && numbers.size === run.length
    // Sure only when the bank data covers the dates and the days a payment for them could fall on.
    const known = !!coveredUntil && !!bankFrom && from >= bankFrom && addDays(to, windowDays) <= coveredUntil
    if (why === "window" && paid >= run.length) return
    out.push({
      counterparty: first.counterparty,
      total_cents: first.total_cents,
      dates: run.map((b) => b.date),
      ids: run.map((b) => b.id),
      sources: run.map((b) => b.source || "manual"),
      paid,
      why,
      sure: why === "invoice" || (known && !twoInvoices),
      // The BTW counted more than once: every booking beyond the payments (one payment at least).
      extra_vat_cents: (first.vat_cents || 0) * Math.max(0, why === "invoice" ? run.length - 1 : run.length - Math.max(paid, 1)),
    })
  }
  // The same invoice number and total of the same party, at any date. A number on two different
  // totals is a supplier reusing its numbers, not a duplicate.
  const byNumber = new Map()
  for (const b of bookings) {
    if (!b.invoice_number || !partyWord(b.counterparty)) continue
    const k = `${partyWord(b.counterparty)}|${b.direction}|${b.total_cents}|${String(b.invoice_number).trim().toLowerCase()}`
    if (!byNumber.has(k)) byNumber.set(k, [])
    byNumber.get(k).push(b)
  }
  // The copies found here (all but the first of each invoice) are not counted again below.
  const invoices = [...byNumber.values()].filter((l) => l.length > 1).map((l) => l.sort((a, b) => (a.date < b.date ? -1 : 1)))
  for (const list of invoices) for (const b of list.slice(1)) repOf.set(b.id, list[0].id)
  const copies = new Set(repOf.keys())
  for (const list of invoices) push(list, "invoice")
  const groups = new Map()
  for (const b of bookings) {
    if (!b.total_cents || !partyWord(b.counterparty) || copies.has(b.id)) continue
    const k = `${partyWord(b.counterparty)}|${b.direction}|${b.total_cents}`
    if (!groups.has(k)) groups.set(k, [])
    groups.get(k).push(b)
  }
  for (const list of groups.values()) {
    if (list.length < 2) continue
    list.sort((a, b) => (a.date < b.date ? -1 : a.date > b.date ? 1 : 0))
    let run = [list[0]]
    for (const b of list.slice(1)) {
      if (days(run[run.length - 1].date, b.date) <= windowDays) run.push(b)
      else {
        if (run.length > 1) push(run, "window")
        run = [b]
      }
    }
    if (run.length > 1) push(run, "window")
  }
  return out.sort((a, b) => b.total_cents - a.total_cents)
}

export default {
  name: "duplicates",
  title: "Duplicate bookings",
  run(e, today, { coveredUntil, settings }) {
    const name = e.config.name
    const found = findDuplicateBookings(e.bookings, e.bank, { windowDays: settings.window_days ?? 3, coveredUntil })
    const bankFrom = e.bank.reduce((m, l) => (!m || l.date < m ? l.date : m), "")
    const sure = found.filter((d) => d.sure)
    const unsure = found.filter((d) => !d.sure)
    // A duplicate in a filed quarter was in the return too, if the return came from these books.
    const filedIn = (d) => {
      const q = quarterOf(d.dates[0])
      return e.config.filed?.[q] ? `. ${q} is filed: if that return used both bookings, correct it with a suppletie` : ""
    }
    const messages = sure.map((d) => ({
      level: "act",
      key: `duplicates:${d.ids.slice().sort().join("+")}`,
      text: `${name}: ${d.counterparty} ${eur(d.total_cents)} is booked ${d.ids.length} times (${d.dates.join(", ")})${d.why === "invoice" ? " with one invoice number" : `, paid ${d.paid} time(s)`}. If it is one receipt, remove the extra booking: its BTW${d.extra_vat_cents ? ` (${eur(d.extra_vat_cents)})` : ""} counts twice${filedIn(d)}`,
    }))
    const row = (d) => [d.dates.join(", "), d.counterparty, eur(d.total_cents), d.why === "invoice" ? "same invoice number" : `paid ${d.paid}×`, d.sources.join(", "), d.ids.join(", ")]
    const head = ["Dates", "Counterparty", "Total", "Bank", "Source", "Bookings"]
    const markdown = [
      `# Duplicate bookings, ${md(name)}`,
      "",
      sure.length ? table(head, sure.map(row)) : "No duplicates found.",
      ...(unsure.length ? ["", `## Cannot tell yet`, "", `Booked twice within a few days, or with two invoice numbers for one amount, where the bank data cannot tell whether both were paid (${bankFrom && coveredUntil ? `it covers ${bankFrom} to ${coveredUntil}` : "no bank data"}). Check the documents.`, "", table(head, unsure.map(row))] : []),
    ].join("\n")
    return { messages, markdown, data: { count: sure.length, extra_vat_cents: sure.reduce((t, d) => t + d.extra_vat_cents, 0), unsure: unsure.length } }
  },
}
