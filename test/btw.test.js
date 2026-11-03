// All data in these tests is invented. No real company, invoice or account appears here.
import { test } from "node:test"
import assert from "node:assert/strict"
import { computeReturn, quarterRange } from "../src/btw.js"

let n = 0
function bk(o) {
  const total = o.total
  const vat = o.vat ?? 0
  return {
    id: `b${++n}`,
    date: "2026-08-15",
    counterparty: "Test BV",
    currency: "EUR",
    documents: ["documents/x.pdf"],
    status: "approved",
    vat_rate: 0,
    ...o,
    total_cents: total,
    vat_cents: vat,
    base_cents: o.base ?? total - vat,
  }
}
const Q3 = { from: "2026-07-01", to: "2026-09-30" }

test("a 21% sale lands in 1a and its BTW is owed in 5a", () => {
  const r = computeReturn([bk({ direction: "income", btw_type: "binnenland", vat_rate: 21, total: 121000, vat: 21000 })], Q3)
  assert.equal(r.rubrieken["1a"].omzet, 100000)
  assert.equal(r.rubrieken["1a"].btw, 21000)
  assert.equal(r["5a"], 21000)
  assert.equal(r["5c"], 21000)
})

test("a 9% sale lands in 1b, not 1a: the rate decides the rubriek", () => {
  const r = computeReturn([bk({ direction: "income", btw_type: "binnenland", vat_rate: 9, total: 10900, vat: 900 })], Q3)
  assert.equal(r.rubrieken["1b"].omzet, 10000)
  assert.equal(r.rubrieken["1a"].ids.length, 0)
})

test("Dutch BTW on a cost is deducted in 5b and lowers what is owed", () => {
  const r = computeReturn(
    [
      bk({ direction: "income", btw_type: "binnenland", vat_rate: 21, total: 121000, vat: 21000 }),
      bk({ direction: "expense", btw_type: "binnenland", vat_rate: 21, total: 12100, vat: 2100 }),
    ],
    Q3,
  )
  assert.equal(r["5b"], 2100)
  assert.equal(r["5c"], 18900)
})

test("a reverse-charged service from outside the EU is owed in 4a and deducted in 5b, so it nets to zero", () => {
  // A US software subscription of 100,00 without VAT: the buyer self-assesses 21,00.
  const r = computeReturn([bk({ direction: "expense", btw_type: "import", total: 10000, vat: 0 })], Q3)
  assert.equal(r.rubrieken["4a"].omzet, 10000)
  assert.equal(r.rubrieken["4a"].btw, 2100)
  assert.equal(r["5b"], 2100)
  assert.equal(r["5c"], 0)
})

test("an EU service lands in 4b, not 4a: the origin decides the rubriek", () => {
  const r = computeReturn([bk({ direction: "expense", btw_type: "icl_verwerving", total: 2079, vat: 0 })], Q3)
  assert.equal(r.rubrieken["4b"].omzet, 2079)
  assert.equal(r.rubrieken["4b"].btw, 437) // 21% of 20,79 = 4,3659 -> 4,37
  assert.equal(r.rubrieken["4a"].ids.length, 0)
})

test("domestic reverse charge on a cost goes to 2a and 5b; on a sale it goes to 1e with no BTW", () => {
  const r = computeReturn(
    [
      bk({ direction: "expense", btw_type: "verlegd", total: 50000, vat: 0 }),
      bk({ direction: "income", btw_type: "verlegd", total: 80000, vat: 0 }),
    ],
    Q3,
  )
  assert.equal(r.rubrieken["2a"].btw, 10500)
  assert.equal(r["5b"], 10500)
  assert.equal(r.rubrieken["1e"].omzet, 80000)
  assert.equal(r.rubrieken["1e"].btw, 0)
})

test("a sale to an EU business goes to 3b with no Dutch BTW", () => {
  const r = computeReturn([bk({ direction: "income", btw_type: "icl_verwerving", total: 500000, vat: 0 })], Q3)
  assert.equal(r.rubrieken["3b"].omzet, 500000)
  assert.equal(r["5a"], 0)
})

test("a credit note (negative amounts) reduces the rubriek it corrects", () => {
  const r = computeReturn(
    [
      bk({ direction: "income", btw_type: "binnenland", vat_rate: 21, total: 121000, vat: 21000 }),
      bk({ direction: "income", btw_type: "binnenland", vat_rate: 21, total: -121000, vat: -21000 }),
    ],
    Q3,
  )
  assert.equal(r.rubrieken["1a"].omzet, 0)
  assert.equal(r["5a"], 0)
})

test("salary or a tax payment (geen) has no BTW effect at all", () => {
  const r = computeReturn([bk({ direction: "expense", btw_type: "geen", total: 300000 })], Q3)
  assert.equal(r["5a"], 0)
  assert.equal(r["5b"], 0)
  assert.equal(r.final, true)
})

test("foreign VAT on a receipt abroad is never deducted, even though the receipt shows it", () => {
  const r = computeReturn([bk({ direction: "expense", btw_type: "buitenlandse_btw", total: 11000, vat: 1000 })], Q3)
  assert.equal(r["5b"], 0)
  assert.equal(r.final, true)
})

test("a booking without a BTW type stays out of the figures and keeps the return a draft", () => {
  const r = computeReturn([bk({ direction: "expense", btw_type: "", total: 12100, vat: 2100 })], Q3)
  assert.equal(r["5b"], 0)
  assert.equal(r.final, false)
  assert.equal(r.issues[0].kind, "unclassified")
})

test("a proposed classification counts in the figures but keeps the return a draft", () => {
  const r = computeReturn([bk({ direction: "expense", btw_type: "binnenland", total: 12100, vat: 2100, status: "proposed" })], Q3)
  assert.equal(r["5b"], 2100)
  assert.equal(r.final, false)
})

test("a cost without a document keeps the return a draft: every deduction needs an invoice", () => {
  const r = computeReturn([bk({ direction: "expense", btw_type: "binnenland", total: 12100, vat: 2100, documents: [] })], Q3)
  assert.ok(r.issues.some((i) => i.kind === "no_document"))
})

test("bookings outside the quarter are left out", () => {
  const r = computeReturn([bk({ direction: "income", btw_type: "binnenland", vat_rate: 21, total: 121000, vat: 21000, date: "2026-10-01" })], Q3)
  assert.equal(r.bookings, 0)
  assert.equal(r["5a"], 0)
})

test("the return for a quarter is due on the last day of the next month", () => {
  assert.deepEqual(quarterRange("2026-Q3"), { from: "2026-07-01", to: "2026-09-30", due: "2026-10-31" })
  assert.deepEqual(quarterRange("2026-Q4"), { from: "2026-10-01", to: "2026-12-31", due: "2027-01-31" })
  assert.equal(quarterRange("2028-Q1").to, "2028-03-31")
})

test("Dutch BTW that may not be deducted stays out of 5b, but the cost counts in full in the P&L", async () => {
  // An invoice addressed to a director personally carries Dutch BTW the company may not deduct.
  const b = { id: "x", date: "2026-08-06", direction: "expense", counterparty: "Software Ltd", total_cents: 2080, vat_cents: 361, base_cents: 1719, btw_type: "niet_aftrekbaar", status: "approved", currency: "EUR", invoice_number: "S-1", documents: ["documents/s-1.pdf"] }
  const ret = computeReturn([b], { from: "2026-07-01", to: "2026-09-30" })
  assert.equal(ret["5b"], 0)
  assert.equal(ret["5c"], 0)
  assert.equal(ret.final, true, "a valid type: the return is not held back")
  const sale = computeReturn([{ ...b, direction: "income" }], { from: "2026-07-01", to: "2026-09-30" })
  assert.ok(sale.issues.some((i) => /niet_aftrekbaar is a cost type/.test(i.text)))
  const { amountOf } = await import("../src/modules/pnl.js")
  assert.equal(amountOf(b), 2080, "the BTW that cannot be reclaimed is part of the cost")
})
