// Profit and loss per month, by category. A management view from the bookings, not the statutory
// annual accounts: no depreciation, accruals or private use.
//
// Cost is the amount the company bears: without the BTW it can reclaim, with the BTW it cannot
// (foreign VAT, exempt costs). Bookings of type "geen" (salary payments, tax, own transfers) are
// outside this view and are shown as one total below it.
import { findRule } from "../rules.js"
import { eur, table } from "./util.js"

const DEDUCTIBLE = new Set(["binnenland", "verlegd", "icl_verwerving", "import"])

export function categoryOf(b, rules) {
  return b.category || findRule(rules, b.counterparty, b.direction)?.category || "uncategorised"
}

/** Cost or revenue of one booking in cents, excluding reclaimable BTW. */
export function amountOf(b) {
  const base = b.base_cents ?? b.total_cents - (b.vat_cents || 0)
  if (b.direction === "income") return base
  return DEDUCTIBLE.has(b.btw_type) ? base : b.total_cents
}

export default {
  name: "pnl",
  title: "Profit and loss",
  run(e, today, { settings }) {
    const months = settings.months ?? 12
    // A fixed run of calendar months up to this one, from the first month with a booking.
    const firstMonth = e.bookings.reduce((m, b) => (!m || b.date < m ? b.date : m), "").slice(0, 7)
    const shown = []
    for (let d = new Date(`${today.slice(0, 7)}-15`), i = 0; i < months; i++, d.setMonth(d.getMonth() - 1)) {
      const m = d.toISOString().slice(0, 7)
      if (!firstMonth || m < firstMonth) break
      shown.unshift(m)
    }
    const cells = new Map()
    const add = (cat, m, v) => {
      if (!cells.has(cat)) cells.set(cat, new Map())
      cells.get(cat).set(m, (cells.get(cat).get(m) || 0) + v)
    }
    let outside = 0
    for (const b of e.bookings) {
      const m = b.date.slice(0, 7)
      if (!shown.includes(m)) continue
      if (b.btw_type === "geen") {
        outside += b.total_cents
        continue
      }
      const v = amountOf(b)
      add(b.direction === "income" ? `revenue: ${categoryOf(b, e.rules)}` : categoryOf(b, e.rules), m, b.direction === "income" ? v : -v)
    }
    const total = (m) => [...cells.values()].reduce((t, c) => t + (c.get(m) || 0), 0)
    const cats = [...cells.keys()].sort((a, b) => (a.startsWith("revenue") === b.startsWith("revenue") ? a.localeCompare(b) : a.startsWith("revenue") ? -1 : 1))
    const rows = cats.map((c) => [c, ...shown.map((m) => (cells.get(c).get(m) ? eur(cells.get(c).get(m)) : "")), eur(shown.reduce((t, m) => t + (cells.get(c).get(m) || 0), 0))])
    rows.push(["**Result**", ...shown.map((m) => `**${eur(total(m))}**`), `**${eur(shown.reduce((t, m) => t + total(m), 0))}**`])
    const markdown = shown.length
      ? [
          `# Profit and loss, ${e.config.name}`,
          "",
          "Per month, from the bookings. Revenue is positive, cost negative, both without reclaimable BTW. A management view, not the annual accounts.",
          "",
          table(["Category", ...shown, "Total"], rows),
          "",
          outside ? `Outside this view (BTW type "geen": salary, tax, own transfers): ${eur(outside)}.` : "",
          cells.has("uncategorised") ? "Give each counterparty a category in rules.csv to fill the uncategorised row." : "",
        ].join("\n")
      : ""
    // A month without any booking has no result: 0 would read as "broke even".
    const booked = new Set(e.bookings.map((b) => b.date.slice(0, 7)))
    return { messages: [], markdown, data: { months: shown, result_cents: Object.fromEntries(shown.filter((m) => booked.has(m)).map((m) => [m, total(m)])) } }
  },
}
