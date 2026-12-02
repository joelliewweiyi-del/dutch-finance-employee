// All data in these tests is invented.
import { test } from "node:test"
import assert from "node:assert/strict"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { classify, readRules, findRule } from "../src/rules.js"
import { matchAll } from "../src/match.js"
import { upsert, readJsonl } from "../src/store.js"
import { parseQontoTransactions, fetchQontoTransactions } from "../src/import/qonto.js"

const RULES = [
  { match: "Cloudco", direction: "expense", btw_type: "import", bank: "match", status: "approved", line: 2 },
  { match: "Kantoor", direction: "expense", btw_type: "binnenland", vat_rate: "21", bank: "match", status: "proposed", line: 3 },
  { match: "Kantoor Plus", direction: "expense", btw_type: "binnenland", vat_rate: "9", bank: "match", status: "approved", line: 4 },
  { match: "Kaartbetalingen", direction: "income", btw_type: "", bank: "aggregate", status: "approved", line: 5 },
  { match: "Eigen rekening", direction: "any", btw_type: "", bank: "ignore", status: "approved", line: 6 },
]

function b(o) {
  return { id: o.id, date: "2026-08-01", direction: "expense", counterparty: "", description: "", total_cents: 0, vat_cents: 0, base_cents: 0, status: "unclassified", btw_type: "", ...o }
}

test("an approved rule beats a proposed one that also fits", () => {
  assert.equal(findRule(RULES, "Kantoor Plus BV", "expense").line, 4)
})

test("classify fills the BTW type from the rules and marks rows from proposed rules as proposed", () => {
  const list = [b({ id: "1", counterparty: "Cloudco Inc" }), b({ id: "2", counterparty: "Kantoor Centraal" })]
  classify(list, RULES)
  assert.equal(list[0].btw_type, "import")
  assert.equal(list[0].status, "approved")
  assert.equal(list[1].status, "proposed")
  assert.equal(list[1].vat_rate, 21)
})

test("classify never changes an approved booking: a filed figure must not move", () => {
  const list = [b({ id: "1", counterparty: "Cloudco Inc", btw_type: "binnenland", status: "approved" })]
  classify(list, RULES)
  assert.equal(list[0].btw_type, "binnenland")
})

test("classify returns unknown counterparties once each, for a person or the model to decide", () => {
  const list = [b({ id: "1", counterparty: "Nieuw BV" }), b({ id: "2", counterparty: "Nieuw BV" })]
  const { unknown } = classify(list, RULES)
  assert.equal(unknown.length, 1)
  assert.equal(list[0].status, "unclassified")
})

test("a bank line matches the booking with the same amount, the right direction and a plausible date", () => {
  const books = [
    b({ id: "inv", counterparty: "Cloudco Inc", total_cents: -0 + 2079, date: "2026-08-01" }),
    b({ id: "far", counterparty: "Cloudco Inc", total_cents: 2079, date: "2026-01-01" }),
  ]
  const bank = [{ id: "l1", date: "2026-08-02", amount_cents: -2079, counterparty: "CLOUDCO", description: "" }]
  matchAll(bank, books, RULES)
  assert.equal(bank[0].match_status, "matched")
  assert.equal(bank[0].booking_id, "inv")
})

test("one invoice is paid once: a second equal payment stays unmatched and is flagged", () => {
  const books = [b({ id: "inv", counterparty: "Cloudco", total_cents: 2079 })]
  const bank = [
    { id: "l1", date: "2026-08-02", amount_cents: -2079, counterparty: "Cloudco", description: "" },
    { id: "l2", date: "2026-08-03", amount_cents: -2079, counterparty: "Cloudco", description: "" },
  ]
  matchAll(bank, books, RULES)
  assert.deepEqual(bank.map((l) => l.match_status).sort(), ["matched", "missing"])
})

test("a payout covered by a periodic booking and an own-account transfer need no document of their own", () => {
  const bank = [
    { id: "l1", date: "2026-08-02", amount_cents: 15000, counterparty: "Kaartbetalingen BV", description: "" },
    { id: "l2", date: "2026-08-02", amount_cents: -50000, counterparty: "Eigen rekening", description: "" },
    { id: "l3", date: "2026-08-02", amount_cents: -999, counterparty: "Onbekend", description: "" },
  ]
  matchAll(bank, [], RULES)
  assert.deepEqual(bank.map((l) => l.match_status), ["aggregate", "ignored", "missing"])
})

test("an advance paid weeks before the invoice date still finds its invoice, but only when the names agree", () => {
  const books = [
    b({ id: "inv", counterparty: "Holthuis Advies", total_cents: 120879, date: "2026-06-29" }),
    b({ id: "other", counterparty: "Iemand Anders", total_cents: 5000, date: "2026-06-29" }),
  ]
  const bank = [
    { id: "l1", date: "2026-06-12", amount_cents: -120879, counterparty: "T C Holthuis Advies", description: "" },
    { id: "l2", date: "2026-05-01", amount_cents: -5000, counterparty: "Onbekend", description: "" },
  ]
  matchAll(bank, books, RULES)
  assert.equal(bank[0].booking_id, "inv")
  assert.equal(bank[1].match_status, "missing")
})

test("a card payment abroad that differs by the exchange margin matches when the names agree, marked approximate", () => {
  const books = [b({ id: "inv", counterparty: "Royal Inn London", total_cents: 2390, date: "2026-05-02" })]
  const bank = [{ id: "l1", date: "2026-05-03", amount_cents: -2374, counterparty: "The Royal Inn on the London", description: "" }]
  matchAll(bank, books, RULES)
  assert.equal(bank[0].booking_id, "inv")
  assert.equal(bank[0].match_quality, "approx")
})

test("an amount that is merely close never matches a stranger: the name must agree", () => {
  const books = [b({ id: "inv", counterparty: "Bakker", total_cents: 2390 })]
  const bank = [{ id: "l1", date: "2026-08-02", amount_cents: -2374, counterparty: "Slager", description: "" }]
  matchAll(bank, books, RULES)
  assert.equal(bank[0].match_status, "missing")
})

test("a manual link is kept: a person's decision outranks the matcher", () => {
  const books = [b({ id: "x", counterparty: "Iets", total_cents: 100 })]
  const bank = [{ id: "l1", date: "2026-08-02", amount_cents: -999, counterparty: "Anders", description: "", manual_booking_id: "x" }]
  matchAll(bank, books, RULES)
  assert.equal(bank[0].booking_id, "x")
})

test("importing the same records twice changes nothing: a repeated run cannot double book", () => {
  const f = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "fm-")), "bank.jsonl")
  const recs = [{ id: "a", date: "2026-08-01", amount_cents: 1 }, { id: "b", date: "2026-08-02", amount_cents: 2 }]
  assert.deepEqual(upsert(f, recs), { added: 2, unchanged: 0 })
  const before = fs.readFileSync(f, "utf8")
  assert.deepEqual(upsert(f, recs), { added: 0, unchanged: 2 })
  assert.equal(fs.readFileSync(f, "utf8"), before)
  assert.equal(readJsonl(f).length, 2)
})

test("the rules file refuses an unknown BTW type instead of silently misfiling", () => {
  const f = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "fm-")), "rules.csv")
  fs.writeFileSync(f, "match,direction,btw_type,vat_rate,bank,category,status,note\nX,expense,binnenlandd,,match,,approved,\n")
  assert.throws(() => readRules(f), /unknown btw_type/)
})

const QONTO = {
  transactions: [
    { transaction_id: "t-1", amount_cents: 2079, side: "debit", status: "completed", settled_at: "2026-10-01T10:00:00.000Z", label: "Cloudco", currency: "EUR", attachment_ids: ["att-1"] },
    { transaction_id: "t-2", amount_cents: 877250, side: "credit", status: "completed", settled_at: "2026-10-01T11:00:00.000Z", label: "Klant Een BV", currency: "EUR" },
    { transaction_id: "t-3", amount_cents: 500, side: "debit", status: "declined", settled_at: "2026-10-01T12:00:00.000Z", label: "X", currency: "EUR" },
  ],
}

test("Qonto: only completed transactions count, debits are negative, ids follow the Qonto id", () => {
  const lines = parseQontoTransactions(QONTO, { iban: "NL00QNTO0000000001" })
  assert.equal(lines.length, 2)
  assert.equal(lines[0].amount_cents, -2079)
  assert.equal(lines[1].amount_cents, 877250)
  assert.equal(parseQontoTransactions(QONTO)[0].id, lines[0].id)
})

test("Qonto: a line with a receipt attached in Qonto counts as documented, not missing", () => {
  const lines = parseQontoTransactions(QONTO)
  matchAll(lines, [], [])
  assert.equal(lines[0].match_status, "attached")
})

test("Qonto: the fetch follows every page", async () => {
  const pages = [
    { transactions: [QONTO.transactions[0]], meta: { next_page: 2 } },
    { transactions: [QONTO.transactions[1]], meta: { next_page: null } },
  ]
  const seen = []
  const fetchImpl = async (url, init) => {
    seen.push({ url, auth: init.headers.Authorization })
    const page = Number(new URL(url).searchParams.get("current_page"))
    return { ok: true, json: async () => pages[page - 1] }
  }
  const lines = await fetchQontoTransactions({ login: "l", secretKey: "s", iban: "NL00", from: "2026-10-01", to: "2026-10-31", fetchImpl })
  assert.equal(lines.length, 2)
  assert.equal(seen.length, 2)
  assert.equal(seen[0].auth, "l:s")
})

test("a booking paid privately is never matched to a card line, so next month's charge stays without its receipt", () => {
  // Bara, 2 Dec 2026: X Premium of 21 Sep was on claim JL-2026-001; the 22 Oct card charge of the same 4.00 took it.
  const onClaim = { id: "bk_x", date: "2026-09-21", direction: "expense", counterparty: "X", total_cents: 400, note: "JL-2026-001 regel 23" }
  const paidBy = { id: "bk_w", date: "2026-09-20", direction: "expense", counterparty: "Wispr AI, Inc.", total_cents: 1500, paid_by: "Joel" }
  const own = { id: "bk_f", date: "2026-10-02", direction: "expense", counterparty: "Figma, Inc.", total_cents: 3086 }
  const line = (id, date, cents, counterparty) => ({ id, date, amount_cents: -cents, counterparty, description: "" })
  const bank = [line("l1", "2026-10-22", 400, "X CORP. PAID FEATURES"), line("l2", "2026-11-21", 1500, "WISPR"), line("l3", "2026-10-03", 3086, "FIGMA")]
  matchAll(bank, [onClaim, paidBy, own], [], { claimPattern: "^(JL-\\d{4}-\\d{3})" })
  assert.deepEqual(bank.map((l) => [l.id, l.match_status, l.booking_id]), [["l1", "missing", undefined], ["l2", "missing", undefined], ["l3", "matched", "bk_f"]])
  // Without the pattern the note is no claim, as before.
  const again = [line("l1", "2026-10-22", 400, "X CORP. PAID FEATURES")]
  matchAll(again, [onClaim], [])
  assert.equal(again[0].booking_id, "bk_x")
})

test("a claim payout that names the claim and pays its total is covered by the claim's bookings, not a payment without a document", () => {
  const pattern = "^(JL-\\d{4}-\\d{3})"
  const lines = [
    { id: "b1", date: "2026-09-23", direction: "expense", counterparty: "Supabase", total_cents: 2231, note: "JL-2026-002 regel 1" },
    { id: "b2", date: "2026-10-21", direction: "expense", counterparty: "Koersverschil", total_cents: 13172, claim: "JL-2026-002" },
  ]
  const pay = (cents, description) => ({ id: "p", date: "2026-10-21", amount_cents: -cents, counterparty: "JOEL WEI YI LIEW", description })
  const ok = [pay(15403, "JL-2026-002")]
  matchAll(ok, lines, [], { claimPattern: pattern })
  assert.equal(ok[0].match_status, "aggregate")
  assert.equal(ok[0].claim, "JL-2026-002")
  const short = [pay(15400, "JL-2026-002")]
  matchAll(short, lines, [], { claimPattern: pattern })
  assert.equal(short[0].match_status, "missing", "a payout that does not pay the claim's total stays open")
  const other = [pay(15403, "JL-2026-0020")]
  matchAll(other, lines, [], { claimPattern: pattern })
  assert.equal(other[0].match_status, "missing", "another claim id")
})
