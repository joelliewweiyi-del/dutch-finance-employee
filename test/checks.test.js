// Checks against the books: duplicates, dates read the wrong way round, and the buyer read as the
// supplier. Mistakes that survive a careful reading of each document. Invented companies.
import { test } from "node:test"
import assert from "node:assert/strict"
import { swapped, crossCheck, findDuplicates, namesItself } from "../src/agent/check.js"
import { watch } from "../src/watch.js"
import { findDuplicateBookings } from "../src/modules/duplicates.js"
import { runModules } from "../src/modules/index.js"
import { toRow } from "../src/agent/read.js"

let n = 0
const line = (date, cents, counterparty, extra = {}) => ({ id: `bank_${++n}`, account: "NL00TEST0000000001", date, amount_cents: cents, counterparty, description: "", seq: n, ...extra })
const booking = (o) => ({ id: `bk_${++n}`, direction: "expense", currency: "EUR", vat_cents: 0, documents: [], status: "approved", ...o })
const entity = (bank, bookings = []) => ({ config: { name: "Test B.V." }, bank, bookings, rules: [], p: {} })

// ---- a proposed booking against the books ----

test("only a date whose day can also be a month has another reading", () => {
  assert.equal(swapped("2026-07-06"), "2026-06-07")
  assert.equal(swapped("2026-07-13"), null, "13 cannot be a month")
  assert.equal(swapped("2026-07-07"), null, "the same date either way")
})

test("a receipt booked earlier by another tool is caught, though the two spell the supplier differently", () => {
  const books = { bookings: [booking({ id: "th_1", date: "2026-05-22", counterparty: "GROOTHANDEL", total_cents: 104830, source: "taxhacker" })], bank: [] }
  const p = { date: "2026-05-22", direction: "expense", counterparty: "Groothandel Noord B.V.", total_cents: 104830 }
  const out = crossCheck(p, books)
  assert.equal(out.length, 1)
  assert.match(out[0], /possibly booked already: 2026-05-22 GROOTHANDEL 1\.048,30 \(th_1\); approving would count its BTW twice/)
  assert.deepEqual(crossCheck({ ...p, total_cents: 105791 }, books), [], "one cent off is another receipt")
  assert.deepEqual(crossCheck({ ...p, direction: "income" }, books), [], "a sale is not a purchase")
})

test("6/7/26 read as 6 July is doubted when the bank paid that amount on 7 June, and the June booking is found", () => {
  const bank = [line("2026-06-07", -2340, "Bakkerij Morgen Amsterdam NLD")]
  const books = { bookings: [booking({ id: "th_2", date: "2026-06-07", counterparty: "Bakkerij Morgen", total_cents: 2340 })], bank }
  const out = crossCheck({ date: "2026-07-06", direction: "expense", counterparty: "Bakkerij Morgen", total_cents: 2340 }, books)
  assert.match(out[0], /the date may read the other way round: the bank paid 23,40 on 2026-06-07, which fits 2026-06-07/)
  assert.match(out[1], /read as 2026-06-07, it is possibly booked already: .*\(th_2\)/)
})

test("no date doubt when the bank also paid near the date as read: a weekly bread order costs the same every week", () => {
  const bank = [line("2026-06-07", -2340, "Bakkerij Morgen"), line("2026-07-06", -2340, "Bakkerij Morgen")]
  assert.deepEqual(crossCheck({ date: "2026-07-06", direction: "expense", counterparty: "Bakkerij Morgen", total_cents: 2340 }, { bookings: [], bank }), [])
})

test("the same invoice number of the same supplier is a duplicate even weeks apart", () => {
  const b = booking({ date: "2026-02-15", counterparty: "Studio Vier", invoice_number: "S4-118", total_cents: 484000 })
  assert.equal(findDuplicates({ date: "2026-04-01", direction: "expense", counterparty: "STUDIO VIER", invoice_number: "S4-118", total_cents: 484000 }, [b]).length, 1)
})

test("a proposed row with a doubt says CHECK, so the review screen shows it in colour", () => {
  const books = { bookings: [booking({ id: "th_3", date: "2026-05-22", counterparty: "GROOTHANDEL", total_cents: 104830 })], bank: [] }
  const a = { date: "2026-05-22", direction: "expense", counterparty: "Groothandel Noord B.V.", total: "1048.30", vat: "181.94", btw_type: "binnenland", confidence: "high" }
  const [row, problems] = toRow(a, "documents/x.pdf", null, books)
  assert.match(row, /CHECK: possibly booked already/)
  assert.equal(problems.length, 1)
  assert.doesNotMatch(toRow(a, "documents/x.pdf", null, { bookings: [], bank: [] })[0], /CHECK/)
})

// ---- duplicates already in the ledger ----

test("one invoice booked twice in a filed quarter is money: its BTW counts twice, so it is an act message", () => {
  const bookings = [
    booking({ date: "2026-02-12", counterparty: "Schoonmaak Direct B.V.", invoice_number: "SD-4471", total_cents: 8812, vat_cents: 1529, source: "taxhacker" }),
    booking({ date: "2026-02-12", counterparty: "Schoonmaak Direct Nederland B.V.", invoice_number: "SD-4471", total_cents: 8812, vat_cents: 1529, source: "taxhacker" }),
  ]
  const filed = { ...entity([], bookings), config: { name: "Test B.V.", filed: { "2026-Q1": "2026-04-28" } } }
  const r = runModules(filed, "2026-10-07", { coveredUntil: "" }).find((m) => m.name === "duplicates")
  assert.match(r.messages[0].text, /2026-Q1 is filed: if that return used both bookings, correct it with a suppletie/, "a filed return is corrected, not just the books")
  assert.equal(r.messages.length, 1)
  assert.equal(r.messages[0].level, "act")
  assert.match(r.messages[0].text, /booked 2 times \(2026-02-12, 2026-02-12\) with one invoice number.*BTW \(15,29\) counts twice/)
  assert.equal(r.data.extra_vat_cents, 1529)
})

test("one invoice number on two different totals is a supplier reusing numbers, not a duplicate", () => {
  const bookings = [
    booking({ date: "2026-02-05", counterparty: "Freelancer", invoice_number: "2025_0001", total_cents: 96800 }),
    booking({ date: "2026-03-03", counterparty: "Freelancer", invoice_number: "2025_0001", total_cents: 72600 }),
  ]
  assert.deepEqual(findDuplicateBookings(bookings, [], { coveredUntil: "2026-06-30" }), [])
})

test("two bookings each paid by its own bank line are two purchases, even when the bank names the party differently", () => {
  // Two managers each bill 6.050,00 on the first of the month; the other tool named the buyer as the party.
  const a = booking({ date: "2026-04-01", counterparty: "Test B.V.", total_cents: 484000 })
  const b = booking({ date: "2026-04-01", counterparty: "Test B.V.", total_cents: 484000 })
  const bank = [line("2026-04-14", -484000, "Manager One B.V.", { booking_id: a.id }), line("2026-04-14", -484000, "Manager Two B.V.", { booking_id: b.id })]
  assert.deepEqual(findDuplicateBookings([a, b], bank, { coveredUntil: "2026-06-30" }), [])
})

test("a pair paid once inside the bank data is a duplicate; the same pair before the bank data starts cannot be judged", () => {
  const bank = [line("2026-04-01", -100, "Other"), line("2026-05-15", -51230, "Drink Co BV")]
  const pair = (d) => [booking({ date: d, counterparty: "Drink Co B.V.", total_cents: 51230, vat_cents: 4230 }), booking({ date: d, counterparty: "Drink Co B.V.", total_cents: 51230, vat_cents: 4230 })]
  const inside = findDuplicateBookings(pair("2026-05-14"), bank, { coveredUntil: "2026-06-30" })
  assert.equal(inside.length, 1)
  assert.equal(inside[0].sure, true)
  assert.equal(inside[0].paid, 1)
  const before = findDuplicateBookings(pair("2026-02-14"), bank, { coveredUntil: "2026-06-30" })
  assert.equal(before[0].sure, false, "the bank data starts in April: no one can tell from it whether February was paid twice")
  const r = runModules(entity(bank, pair("2026-02-14")), "2026-10-07", { coveredUntil: "2026-06-30" }).find((m) => m.name === "duplicates")
  assert.equal(r.messages.length, 0)
  assert.match(r.markdown, /## Cannot tell yet/)
})

test("two different invoice numbers paid once are listed for a person, never claimed as a duplicate", () => {
  // An order confirmation and its invoice look like this; so do two real orders paid together.
  const bank = [line("2026-04-01", -100, "Other"), line("2026-05-25", -16335, "Pakketpro")]
  const bookings = [
    booking({ date: "2026-05-23", counterparty: "PAKKETPRO", invoice_number: "N-0001", total_cents: 16335 }),
    booking({ date: "2026-05-24", counterparty: "PAKKETPRO", invoice_number: "INV-2002", total_cents: 16335 }),
  ]
  const [d] = findDuplicateBookings(bookings, bank, { coveredUntil: "2026-06-30" })
  assert.equal(d.sure, false)
})

// ---- the buyer read as the supplier ----

test("a booking that names the company itself has the wrong party, in any spelling of the name", () => {
  assert.equal(namesItself("Ontvanger Zonnehuis B.V", "Zonnehuis B.V."), true)
  assert.equal(namesItself("ZONNEHUIS BV", "Zonnehuis B.V."), true)
  assert.equal(namesItself("Zonnehuys Amsterdam", "Zonnehuis B.V."), false)
  assert.equal(namesItself("Molen Bakery", "Molen Technologies B.V."), false, "a supplier sharing a first word is another company")
})

test("the watch list counts bookings that name the company itself; a proposed row with that error says CHECK", () => {
  const bookings = [booking({ date: "2026-05-01", counterparty: "Test B.V.", description: "Monthly fee", total_cents: 484000 }), booking({ date: "2026-05-02", counterparty: "Supplier", total_cents: 100 })]
  const msgs = watch({ config: { name: "Test B.V." }, bank: [], bookings }, "2026-05-10")
  assert.ok(msgs.some((m) => /1 booking\(s\) name Test B\.V\. itself as the counterparty.*Monthly fee/.test(m.text)))
  const a = { date: "2026-05-22", direction: "expense", counterparty: "TEST BV", total: "10.00", vat: "0", btw_type: "geen", confidence: "high" }
  assert.match(toRow(a, "documents/x.pdf", null, { config: { name: "Test B.V." }, bookings: [], bank: [] })[0], /CHECK: the counterparty is Test B\.V\. itself/)
})

test("a date outside the books needs a person: '29/06/25' on an invoice paid in 2026 is a typo, read faithfully", () => {
  const a = { date: "2025-06-29", direction: "expense", counterparty: "Freelancer", total: "1208.79", vat: "209.79", btw_type: "binnenland", confidence: "high" }
  const books = { config: { name: "Test B.V.", start: "2026-01-01" }, bookings: [], bank: [], today: "2026-10-07" }
  assert.match(toRow(a, "documents/x.pdf", null, books)[0], /CHECK: dated 2025-06-29, before these books start \(2026-01-01\)/)
  assert.match(toRow({ ...a, date: "2026-11-02" }, "documents/x.pdf", null, books)[0], /CHECK: dated 2026-11-02, after today/)
  assert.doesNotMatch(toRow({ ...a, date: "2026-06-29" }, "documents/x.pdf", null, books)[0], /CHECK/)
  assert.doesNotMatch(toRow({ ...a, date: "" }, "documents/x.pdf", null, books)[0], /CHECK: dated/, "no date is its own problem")
})

test("an invoice paid in two parts is one payment: the second booking of it is still a duplicate", () => {
  const a = booking({ date: "2026-05-01", counterparty: "Builder B.V.", total_cents: 100000, vat_cents: 17355 })
  const b = booking({ date: "2026-05-01", counterparty: "Builder B.V.", total_cents: 100000, vat_cents: 17355 })
  const bank = [line("2026-04-01", -1, "Other"), line("2026-05-10", -50000, "Builder B.V.", { booking_id: a.id }), line("2026-05-20", -50000, "Builder B.V.", { booking_id: a.id })]
  const [d] = findDuplicateBookings([a, b], bank, { coveredUntil: "2026-06-30" })
  assert.equal(d.paid, 1)
  assert.equal(d.sure, true)
})

test("a credit note is not a duplicate of the purchase it refunds", () => {
  const books = { bookings: [booking({ date: "2026-05-22", counterparty: "Shop B.V.", total_cents: 12100 })], bank: [] }
  assert.deepEqual(crossCheck({ date: "2026-05-23", direction: "expense", counterparty: "Shop B.V.", total_cents: -12100 }, books), [])
})

test("overlapping invoice and window findings count each extra booking's BTW once", () => {
  const mk = (inv) => booking({ date: "2026-05-01", counterparty: "Shop B.V.", invoice_number: inv, total_cents: 12100, vat_cents: 2100 })
  const list = [mk("A"), mk("A"), mk("")]
  const bank = [line("2026-04-01", -1, "Other"), line("2026-05-01", -12100, "Shop B.V.")]
  const found = findDuplicateBookings(list, bank, { coveredUntil: "2026-06-30" })
  assert.equal(found.reduce((t, d) => t + d.extra_vat_cents, 0), 4200, "three bookings, one purchase: two extra")
})

test("a pair on the last day of the bank data is not sure: its payments may fall after it", () => {
  const pair = [booking({ date: "2026-06-30", counterparty: "Shop B.V.", total_cents: 500 }), booking({ date: "2026-06-30", counterparty: "Shop B.V.", total_cents: 500 })]
  const [d] = findDuplicateBookings(pair, [line("2026-04-01", -1, "Other")], { coveredUntil: "2026-06-30" })
  assert.equal(d.sure, false)
})

test("a supplier whose name contains the company's is another company", () => {
  assert.equal(namesItself("Zonnehuis Catering B.V.", "Zonnehuis B.V."), false)
  assert.equal(namesItself("Bill to: Zonnehuis BV", "Zonnehuis B.V."), true)
  assert.equal(namesItself("ZONNEHUIS T.a.v. Finance", "Zonnehuis B.V."), true)
  assert.equal(namesItself("Houtbouw ZONNEHUIS B.V.", "Zonnehuis B.V."), false, "the supplier with the buyer stuck on: another problem")
})

test("a payment matched to an invoice's second booking still pays that invoice: no second duplicate is claimed", () => {
  const mk = (inv) => booking({ date: "2026-05-01", counterparty: "Shop B.V.", invoice_number: inv, total_cents: 12100, vat_cents: 2100 })
  const [a1, a2, blank] = [mk("A"), mk("A"), mk("")]
  const bank = [line("2026-04-01", -1, "Other"), line("2026-05-01", -12100, "Shop B.V.", { booking_id: a2.id }), line("2026-05-01", -12100, "Shop B.V.", { booking_id: blank.id })]
  const found = findDuplicateBookings([a1, a2, blank], bank, { coveredUntil: "2026-06-30" })
  assert.deepEqual(found.map((d) => d.why), ["invoice"], "two purchases, one booked twice")
  assert.equal(found[0].extra_vat_cents, 2100)
})
