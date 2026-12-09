// The finance modules on invented companies. Each test says why the rule matters.
import { test } from "node:test"
import assert from "node:assert/strict"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { spawnSync } from "node:child_process"
import { runModules } from "../src/modules/index.js"
import { findSubscriptions, cadenceOf } from "../src/modules/subscriptions.js"
import { findDoublePayments } from "../src/modules/payables.js"
import { amountOf } from "../src/modules/pnl.js"
import { expectedFlows, balanceNow } from "../src/modules/cash.js"

let n = 0
const line = (date, cents, counterparty, extra = {}) => ({ id: `bank_${++n}`, account: "NL00TEST0000000001", date, amount_cents: cents, counterparty, description: "", seq: n, ...extra })
const booking = (o) => ({ id: `bk_${++n}`, currency: "EUR", vat_cents: 0, documents: [], status: "approved", ...o })
const entity = (bank, bookings = [], config = {}) => ({ config: { name: "Test B.V.", ...config }, bank, bookings, rules: [], p: {} })
const mod = (results, name) => results.find((m) => m.name === name)

// ---- subscriptions ----

test("one supplier can run two subscriptions; both are found, each with its own price", () => {
  const bank = [
    line("2026-04-07", -2500, "Webhost Co"), line("2026-05-05", -2500, "Webhost Co"), line("2026-06-03", -2500, "Webhost Co"),
    line("2026-04-23", -4500, "Webhost Co"), line("2026-05-25", -4500, "Webhost Co"), line("2026-06-23", -4500, "Webhost Co"),
  ]
  const subs = findSubscriptions(bank)
  assert.deepEqual(subs.map((s) => [s.cadence, s.amount_cents]), [["monthly", 4500], ["monthly", 2500]])
})

test("people paid monthly with changing amounts are not subscriptions; neither is a shop visited at random", () => {
  const bank = [
    line("2026-04-10", -36000, "Freelancer A"), line("2026-05-14", -52000, "Freelancer A"), line("2026-06-12", -67000, "Freelancer A"),
    line("2026-04-01", -798, "Albert Heijn 1234 AMSTERDAM NLD"), line("2026-04-03", -812, "Albert Heijn 1234 AMSTERDAM NLD"), line("2026-05-29", -805, "Albert Heijn 1234 AMSTERDAM NLD"),
  ]
  assert.deepEqual(findSubscriptions(bank), [])
})

test("a price rise is reported; a stopped subscription is not counted in the monthly total", () => {
  const bank = [
    line("2026-01-05", -1000, "Tool Inc"), line("2026-02-05", -1000, "Tool Inc"), line("2026-03-05", -1000, "Tool Inc"),
    line("2026-01-10", -5000, "Old Saas"), line("2026-02-10", -5000, "Old Saas"), line("2026-03-10", -5000, "Old Saas"),
    line("2026-04-05", -1100, "Tool Inc"),
  ]
  const r = mod(runModules(entity(bank), "2026-04-25", { coveredUntil: "2026-04-24" }), "subscriptions")
  assert.equal(r.data.running, 1, "Old Saas stopped after March")
  assert.equal(r.data.stopped[0].counterparty, "Old Saas")
  assert.equal(r.data.monthly_cents, 1100, "what it costs now")
  assert.match(r.messages[0].text, /Tool Inc costs 11,00 monthly since 2026-04-05, was 10,00/)
  const later = mod(runModules(entity(bank), "2026-06-20", { coveredUntil: "2026-06-30" }), "subscriptions")
  assert.equal(later.messages.length, 0, "old news after 45 days")
  assert.equal(cadenceOf(["2026-01-01", "2026-01-02", "2026-03-30"]), null, "no steady rhythm")
})

// ---- payables ----

test("the same amount to the same supplier on the same day, with one invoice, is a possible double payment", () => {
  const bank = [line("2026-06-12", -132550, "timmerbedrijf"), line("2026-06-12", -132550, "timmerbedrijf")]
  const d = findDoublePayments(bank)
  assert.equal(d.length, 1)
  assert.equal(d[0].extra_cents, 132550)
  const r = mod(runModules(entity(bank), "2026-06-20"), "payables")
  assert.equal(r.messages[0].level, "act", "money at stake: every day until dismissed")
  assert.match(r.messages[0].text, /ask for 1\.325,50 back/)
})

test("two payments that each match their own invoice, an instalment a cent apart, or two weeks apart are not doubles", () => {
  const bank = [
    line("2026-05-22", -138900, "Event Partner", { booking_id: "inv1" }), line("2026-05-22", -138900, "Event Partner", { booking_id: "inv2" }),
    line("2026-06-02", -120010, "Garden Supplies AS"), line("2026-06-02", -120011, "Garden Supplies AS"),
    line("2026-06-02", -51230, "Drink Co"), line("2026-06-20", -51230, "Drink Co"),
  ]
  assert.deepEqual(findDoublePayments(bank), [])
})

test("a dismissed message stays silent; the report still lists the pair", () => {
  const bank = [line("2026-06-12", -9930, "Freelancer K"), line("2026-06-12", -9930, "Freelancer K")]
  const key = mod(runModules(entity(bank), "2026-06-20"), "payables").messages[0].key
  const r = mod(runModules(entity(bank, [], { dismissed: [key] }), "2026-06-20"), "payables")
  assert.equal(r.messages.length, 0)
  assert.match(r.markdown, /Freelancer K/)
})

test("a bill is late only when the bank data reaches past its due date", () => {
  const bookings = [booking({ date: "2026-05-01", direction: "expense", counterparty: "Supplier", total_cents: 50000, due_date: "2026-05-31" })]
  const known = mod(runModules(entity([], bookings), "2026-06-20", { coveredUntil: "2026-06-15" }), "payables")
  assert.ok(known.messages.some((m) => /past their due date/.test(m.text)))
  const unknown = mod(runModules(entity([], bookings), "2026-06-20", { coveredUntil: "2026-05-20" }), "payables")
  assert.ok(!unknown.messages.some((m) => /past their due date/.test(m.text)), "maybe paid after the data stops")
})

// ---- receivables ----

test("sales from before the first bank line are not called unpaid; a late invoice gets a draft reminder", () => {
  const bank = [line("2026-04-01", -100, "Bank")]
  const bookings = [
    booking({ date: "2026-03-31", direction: "income", counterparty: "Stripe", total_cents: 1000000 }),
    booking({ date: "2026-04-10", direction: "income", counterparty: "Klant", invoice_number: "2026-7", total_cents: 121000, due_date: "2026-05-10" }),
  ]
  const r = mod(runModules(entity(bank, bookings), "2026-06-20", { coveredUntil: "2026-06-15" }), "receivables")
  assert.equal(r.data.open_cents, 121000)
  assert.match(r.markdown, /1 sale\(s\) from before the bank data/)
  assert.match(r.markdown, /Beste Klant,[\s\S]*2026-7[\s\S]*36 dagen open/, "late as far as the bank data reaches (15 June), not to today")
  assert.equal(r.messages.length, 0, "the watch list already sends the daily message")
  const en = mod(runModules(entity(bank, bookings, { language: "en" }), "2026-06-20", { coveredUntil: "2026-06-15" }), "receivables")
  assert.match(en.markdown, /Dear Klant,/)
})

// ---- profit and loss ----

test("cost excludes BTW the company reclaims and includes BTW it cannot; salary and tax stay outside", () => {
  assert.equal(amountOf({ direction: "expense", btw_type: "binnenland", total_cents: 12100, vat_cents: 2100, base_cents: 10000 }), 10000)
  assert.equal(amountOf({ direction: "expense", btw_type: "buitenlandse_btw", total_cents: 12000, vat_cents: 2000, base_cents: 10000 }), 12000)
  const bookings = [
    booking({ date: "2026-05-02", direction: "income", counterparty: "Klant", total_cents: 121000, vat_cents: 21000, base_cents: 100000, btw_type: "binnenland", category: "omzet" }),
    booking({ date: "2026-05-03", direction: "expense", counterparty: "Hosting", total_cents: 12100, vat_cents: 2100, base_cents: 10000, btw_type: "binnenland", category: "software" }),
    booking({ date: "2026-05-25", direction: "expense", counterparty: "Belastingdienst", total_cents: 50000, btw_type: "geen" }),
  ]
  const r = mod(runModules(entity([], bookings), "2026-06-10"), "pnl")
  assert.deepEqual(r.data.months, ["2026-05", "2026-06"], "calendar months, also an empty one")
  assert.equal(r.data.result_cents["2026-05"], 90000)
  assert.match(r.markdown, /Outside this view .*500,00/)
})

// ---- cash ----

test("cash: the latest balance, then BTW, bills, invoices and subscriptions that fall due", () => {
  const bank = [
    line("2026-08-05", -1000, "Tool Inc", { balance_after_cents: 600000 }), line("2026-09-05", -1000, "Tool Inc", { balance_after_cents: 500000 }),
    line("2026-10-05", -1000, "Tool Inc", { balance_after_cents: 300000 }),
  ]
  const bookings = [
    booking({ date: "2026-08-01", direction: "income", counterparty: "Klant", total_cents: 121000, vat_cents: 21000, base_cents: 100000, btw_type: "binnenland", vat_rate: 21 }),
    booking({ date: "2026-10-01", direction: "income", counterparty: "Late Klant", total_cents: 50000, due_date: "2026-10-05", btw_type: "geen" }),
    booking({ date: "2026-10-02", direction: "expense", counterparty: "Supplier", total_cents: 400000, due_date: "2026-10-20", btw_type: "geen" }),
  ]
  const e = entity(bank, bookings, { start: "2026-07-01" })
  assert.equal(balanceNow(bank).cents, 300000)
  const flows = expectedFlows(e, "2026-10-07", "2026-11-06")
  assert.deepEqual(flows.map((f) => [f.date, f.what, f.cents]), [
    ["2026-10-20", "bill Supplier", -400000],
    ["2026-10-31", "BTW 2026-Q3", -21000],
    ["2026-11-05", "Tool Inc (monthly)", -1000],
  ], "the late sales invoice is not counted on")
  const r = mod(runModules(e, "2026-10-07"), "cash")
  assert.equal(r.messages[0].level, "act")
  assert.match(r.messages[0].text, /cash runs short on 2026-11-05: balance 3\.000,00, then -1\.220,00/)
})

// ---- the module runner ----

test("a module that breaks is an error line; the other modules still run; a module can be switched off", () => {
  const broken = { name: "broken", title: "Broken", run() { throw new Error("boom") } }
  const r = runModules(entity([], [], { modules: { pnl: false } }), "2026-06-10", { extra: [broken] })
  assert.equal(mod(r, "broken").error, "boom")
  assert.ok(mod(r, "cash"))
  assert.equal(mod(r, "pnl"), undefined)
})

test("fm run writes a report per module, and fm dismiss silences one message", () => {
  const dir = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "fm-mod-")), "co")
  const fm = (...a) => {
    const r = spawnSync(process.execPath, [path.resolve("bin/fm.js"), ...a], { encoding: "utf8" })
    if (r.status !== 0) throw new Error(r.stderr)
    return r.stdout
  }
  fm("init", dir, "--name", "Test B.V.", "--start", "2026-04-01")
  fs.writeFileSync(path.join(dir, "inbox", "bank.csv"), [
    '"Date";"Name / Description";"Account";"Counterparty";"Code";"Debit/credit";"Amount (EUR)";"Transaction type";"Notifications";"Resulting balance";"Tag"',
    '"20260612";"timmerbedrijf";"NL00INGB0000000001";"";"OV";"Debit";"1325,50";"Transfer";"x";"100,00";""',
    '"20260612";"timmerbedrijf";"NL00INGB0000000001";"";"OV";"Debit";"1325,50";"Transfer";"y";"-1225,50";""',
  ].join("\n"))
  const out = JSON.parse(fm("run", dir, "--today", "2026-06-20"))
  for (const f of ["subscriptions", "payables", "cash"]) assert.ok(fs.existsSync(path.join(dir, "reports", `${f}.md`)), f)
  const msg = out.messages.find((m) => /paid 1\.325,50 2 times/.test(m.text))
  assert.ok(msg)
  fm("dismiss", dir, msg.key)
  const again = JSON.parse(fm("run", dir, "--today", "2026-06-20"))
  assert.ok(!again.messages.some((m) => /paid 1\.325,50 2 times/.test(m.text)))
})

test("a month without bookings has no result, so the dashboard shows a dash and never a false zero", () => {
  const bookings = [booking({ date: "2026-05-02", direction: "income", counterparty: "Klant", total_cents: 1000, base_cents: 1000, btw_type: "export" })]
  const r = mod(runModules(entity([], bookings), "2026-07-10"), "pnl")
  assert.deepEqual(Object.keys(r.data.result_cents), ["2026-05"])
})

// ---- expense claims ----

test("a claim is paid when a transfer names it and pays its total to the cent", () => {
  const lines = [
    booking({ date: "2026-08-08", direction: "expense", counterparty: "Domain Co", total_cents: 581, note: "EX-2026-001 regel 1" }),
    booking({ date: "2026-08-20", direction: "expense", counterparty: "Tool Inc", total_cents: 1500, note: "EX-2026-001 regel 2" }),
  ]
  const settings = { modules: { claims: { claim_pattern: "^(EX-\\d{4}-\\d{3})" } } }
  const paid = mod(runModules(entity([line("2026-10-06", -2081, "J. Person", { description: "EX-2026-001" })], lines, settings), "2026-10-07", { coveredUntil: "2026-10-06" }), "claims")
  assert.deepEqual(paid.data.claims.map((c) => [c.id, c.total_cents, c.status]), [["EX-2026-001", 2081, "paid 2026-10-06"]])
  assert.equal(paid.messages.length, 0)
  const short = mod(runModules(entity([line("2026-10-06", -2000, "J. Person", { description: "EX-2026-001" })], lines, settings), "2026-10-07", { coveredUntil: "2026-10-06" }), "claims")
  assert.match(short.messages[0].text, /claim EX-2026-001 is 20,81, but 20,00 was paid out/)
  assert.equal(short.messages[0].level, "act", "a person is owed money or was overpaid")
})

test("costs paid privately and not on a claim are gathered, and count as money owed in cash", () => {
  const bookings = [
    booking({ date: "2026-09-02", direction: "expense", counterparty: "Figma", total_cents: 1452, paid_by: "Sam" }),
    booking({ date: "2026-09-05", direction: "expense", counterparty: "Train", total_cents: 880, paid_by: "Sam" }),
    booking({ date: "2026-09-06", direction: "expense", counterparty: "Hosting", total_cents: 999, claim: "EX-2026-002" }),
  ]
  const r = runModules(entity([], bookings), "2026-10-07", { coveredUntil: "2026-10-06" })
  const claims = mod(r, "claims")
  assert.match(claims.messages[0].text, /2 cost\(s\) paid privately by Sam wait for a claim, together 23,32/)
  assert.equal(claims.data.claims[0].status, "not paid by 2026-10-06")
  const flows = mod(r, "cash").data.flows.map((f) => [f.what, f.cents])
  assert.deepEqual(flows, [["paid privately by Sam", -2332], ["claim EX-2026-002", -999]])
})

// ---- review round 10 ----

test("text from a document cannot inject HTML into a report", () => {
  const bank = [line("2026-06-12", -500, "<img src=x onerror=alert(1)>"), line("2026-06-12", -500, "<img src=x onerror=alert(1)>")]
  const r = mod(runModules(entity(bank), "2026-06-20"), "payables")
  assert.ok(!r.markdown.includes("<img"), r.markdown)
  assert.match(r.markdown, /&lt;img src=x/)
})

test("a sale invoiced before the bank data starts is not called open, even when due after", () => {
  const bank = [line("2026-04-01", -100, "Bank")]
  const bookings = [booking({ date: "2026-03-01", direction: "income", counterparty: "Klant", total_cents: 50000, due_date: "2026-04-15" })]
  const r = mod(runModules(entity(bank, bookings), "2026-05-20", { coveredUntil: "2026-05-15" }), "receivables")
  assert.equal(r.data.open_cents, 0, "it may have been paid in March, before the data")
})

test("a late bill is late as of the bank data, and its dismissal holds the next day", () => {
  const bookings = [booking({ date: "2026-05-01", direction: "expense", counterparty: "Supplier", total_cents: 50000, due_date: "2026-05-31" })]
  const day1 = mod(runModules(entity([], bookings), "2026-06-20", { coveredUntil: "2026-06-15" }), "payables").messages[0]
  assert.match(day1.text, /not paid by 2026-06-15, where the bank data ends/)
  const day2 = mod(runModules(entity([], bookings, { dismissed: [day1.key] }), "2026-06-21", { coveredUntil: "2026-06-15" }), "payables")
  assert.equal(day2.messages.length, 0, "same bills, same key")
})

test("cash: a filed return stays owed until the payment shows; a booked bill is not counted again as a subscription", () => {
  const bank = [line("2026-07-10", -10000, "Tool Inc"), line("2026-08-10", -10000, "Tool Inc"), line("2026-09-10", -10000, "Tool Inc")]
  const bookings = [
    booking({ date: "2026-08-01", direction: "income", counterparty: "Klant", total_cents: 121000, vat_cents: 21000, base_cents: 100000, btw_type: "binnenland", vat_rate: 21 }),
    booking({ date: "2026-10-01", direction: "expense", counterparty: "Tool Inc", total_cents: 10000, due_date: "2026-10-10", btw_type: "geen" }),
  ]
  const e = entity(bank, bookings, { start: "2026-07-01", filed: { "2026-Q3": "2026-10-05" } })
  const flows = expectedFlows(e, "2026-10-07", "2026-10-31", "2026-10-06").map((f) => [f.date, f.what, f.cents])
  assert.deepEqual(flows, [["2026-10-10", "bill Tool Inc", -10000], ["2026-10-31", "BTW 2026-Q3 (filed, not yet paid)", -21000]])
  const paid = entity([...bank, line("2026-10-20", -21000, "Belastingdienst")], bookings, { start: "2026-07-01", filed: { "2026-Q3": "2026-10-05" } })
  assert.ok(!expectedFlows(paid, "2026-10-07", "2026-10-31", "2026-10-20").some((f) => /BTW/.test(f.what)))
})

test("cash: a BTW payment of the whole-euro form amount counts as paid, even when the cents differ by more than a euro", () => {
  // 1a 1.522,50 + 4a 144,34 + 4b 5,36 owed, 287,98 deducted: 1.384,22 to the cent, 1.383 on the form.
  const bookings = [
    booking({ date: "2026-09-11", direction: "income", counterparty: "Klant", total_cents: 877250, vat_cents: 152250, base_cents: 725000, btw_type: "binnenland", vat_rate: 21 }),
    booking({ date: "2026-08-01", direction: "expense", counterparty: "US Tool", total_cents: 68735, vat_cents: 14434, base_cents: 68735, btw_type: "import", vat_rate: 21 }),
    booking({ date: "2026-08-02", direction: "expense", counterparty: "EU Tool", total_cents: 2549, vat_cents: 536, base_cents: 2549, btw_type: "icl_verwerving", vat_rate: 21 }),
    booking({ date: "2026-08-03", direction: "expense", counterparty: "NL Tool", total_cents: 79676, vat_cents: 13828, base_cents: 65848, btw_type: "binnenland", vat_rate: 21 }),
  ]
  const opts = { start: "2026-07-01", filed: { "2026-Q3": "2026-10-26" } }
  const unpaid = expectedFlows(entity([], bookings, opts), "2026-11-13", "2026-12-31", "2026-11-13").filter((f) => /BTW 2026-Q3/.test(f.what))
  assert.deepEqual(unpaid.map((f) => f.cents), [-138422])
  const paid = entity([line("2026-10-26", -138300, "Belastingdienst ")], bookings, opts)
  assert.ok(!expectedFlows(paid, "2026-11-13", "2026-12-31", "2026-11-13").some((f) => /BTW 2026-Q3/.test(f.what)))
})

test("cash: old bank data does not stop the subscriptions; a dip before an incoming invoice still warns", () => {
  const bank = [line("2026-01-05", -1000, "Tool Inc"), line("2026-02-05", -1000, "Tool Inc"), line("2026-03-05", -1000, "Tool Inc", { balance_after_cents: 10000 })]
  assert.ok(expectedFlows(entity(bank), "2026-06-01", "2026-06-30", "2026-03-31").some((f) => /Tool Inc/.test(f.what)), "the data stops in March; that is no proof it stopped")
  const bookings = [
    booking({ date: "2026-05-30", direction: "expense", counterparty: "Supplier", total_cents: 20000, due_date: "2026-06-02", btw_type: "geen" }),
    booking({ date: "2026-05-30", direction: "income", counterparty: "Klant", total_cents: 50000, due_date: "2026-06-20", btw_type: "geen" }),
  ]
  const recent = [...bank, line("2026-05-31", -100, "Bank fee", { balance_after_cents: 10000 })]
  const r = mod(runModules(entity(recent, bookings), "2026-06-01", { coveredUntil: "2026-05-31" }), "cash")
  assert.match(r.messages[0].text, /cash runs short on 2026-06-02/)
})

test("cash: with one account's balance unknown, the total is partial and no shortage is claimed", () => {
  const bank = [line("2026-06-01", -100, "X", { balance_after_cents: 100, account: "NL01" }), line("2026-06-01", -100, "Y", { account: "NL02" })]
  const bookings = [booking({ date: "2026-06-01", direction: "expense", counterparty: "Supplier", total_cents: 20000, due_date: "2026-06-05", btw_type: "geen" })]
  const r = mod(runModules(entity(bank, bookings), "2026-06-02", { coveredUntil: "2026-06-01" }), "cash")
  assert.deepEqual(r.data.partial, ["NL02"])
  assert.equal(r.messages.length, 0)
  assert.match(r.markdown, /Not included, no balance known: NL02/)
})

// ---- review round 11 ----

test("claims: CLAIM-10 does not settle CLAIM-1; a partial payout leaves the rest owed, also in cash", () => {
  const bookings = [
    booking({ date: "2026-09-01", direction: "expense", counterparty: "A", total_cents: 10000, claim: "CLAIM-1" }),
    booking({ date: "2026-09-01", direction: "expense", counterparty: "B", total_cents: 10000, claim: "CLAIM-10" }),
  ]
  const bank = [line("2026-09-20", -10000, "Person", { description: "CLAIM-10" }), line("2026-09-21", -4000, "Person", { description: "CLAIM-1 part" })]
  const r = runModules(entity(bank, bookings), "2026-10-01", { coveredUntil: "2026-09-30" })
  const c = Object.fromEntries(mod(r, "claims").data.claims.map((x) => [x.id, x]))
  assert.equal(c["CLAIM-10"].owed_cents, 0)
  assert.equal(c["CLAIM-1"].owed_cents, 6000)
  assert.deepEqual(mod(r, "cash").data.flows.map((f) => [f.what, f.cents]), [["claim CLAIM-1 (rest)", -6000]])
})

test("cash: a cost paid privately with a due date is owed once, to the person", () => {
  const bookings = [booking({ date: "2026-09-01", direction: "expense", counterparty: "Supplier", total_cents: 10000, due_date: "2026-10-15", paid_by: "Sam" })]
  const flows = expectedFlows(entity([], bookings), "2026-10-01", "2026-10-31").map((f) => [f.what, f.cents])
  assert.deepEqual(flows, [["paid privately by Sam", -10000]])
})

test("cash: one BTW payment settles one quarter, not every quarter with the same amount", () => {
  const sale = (d) => booking({ date: d, direction: "income", counterparty: "Klant", total_cents: 121000, vat_cents: 21000, base_cents: 100000, btw_type: "binnenland", vat_rate: 21 })
  const e = entity([line("2026-07-20", -21000, "Belastingdienst")], [sale("2026-02-01"), sale("2026-05-01")], { start: "2026-01-01" })
  const btw = expectedFlows(e, "2026-07-25", "2026-08-31", "2026-07-24").filter((f) => /BTW/.test(f.what)).map((f) => f.what)
  assert.deepEqual(btw, ["BTW 2026-Q2"], "the July payment paid Q1; Q2 is still owed")
})

test("a claim id from a bookings file cannot inject HTML into the report", () => {
  const bookings = [booking({ date: "2026-09-01", direction: "expense", counterparty: "A", total_cents: 100, claim: "<img src=x onerror=alert(1)>" })]
  const r = mod(runModules(entity([], bookings), "2026-10-01"), "claims")
  assert.ok(!r.markdown.includes("<img"))
})

test("an old balance is shown with its date and never projected or called short", () => {
  const bank = [line("2026-06-30", -100, "X", { balance_after_cents: 1000 })]
  const bookings = [booking({ date: "2026-09-01", direction: "expense", counterparty: "Supplier", total_cents: 500000, due_date: "2026-10-10", btw_type: "geen" })]
  const r = mod(runModules(entity(bank, bookings), "2026-10-07", { coveredUntil: "2026-06-30" }), "cash")
  assert.equal(r.data.stale, true)
  assert.equal(r.messages.length, 0, "what happened since June is not in the books")
  assert.match(r.markdown, /That is 99 days ago/)
  assert.match(r.markdown, /\| 30 days \| -5\.000,00 \| unknown \|/)
})

test("claims lists only costs old enough within bank coverage and without any bank link or known payer", () => {
  const cost = (extra) => booking({ date: "2026-10-12", direction: "expense", counterparty: "Paper Co", description: "Supplies", total_cents: 581, documents: ["documents/paper.pdf"], ...extra })
  const matched = cost({})
  const linked = cost({})
  const candidates = [cost({}), cost({ date: "2026-10-13", total_cents: 1500 })]
  const bookings = [
    matched, linked, ...candidates,
    cost({ date: "2026-10-14" }),
    cost({ date: "2026-09-30" }),
    cost({ paid_by: "J. Person" }),
    cost({ claim: "CLAIM-1" }),
    cost({ note: "EX-2026-001 line 1" }),
    cost({ direction: "income" }),
    cost({ documents: [] }), // no document: the message would claim one
  ]
  const bank = [
    line("2026-10-20", -581, "Paper Co", { match_status: "matched", booking_id: matched.id }),
    line("2026-10-01", -581, "Paper Co", { match_status: "missing", booking_id: linked.id }),
  ]
  const config = { modules: { claims: { claim_pattern: "^(EX-\\d{4}-\\d{3})" } } }
  const r = mod(runModules(entity(bank, bookings, config), "2026-10-30", { coveredUntil: "2026-10-20" }), "claims")
  assert.equal(r.data.candidates_cents, 2081, "581 + 1500 stays exact in cents")
  assert.deepEqual(r.messages.filter((m) => /Paid privately\?/.test(m.text)).map(({ level, text }) => ({ level, text })), [
    { level: "info", text: "Test B.V.: 2 cost(s) with a document were not found in the bank, together 20,81. Paid privately?" },
  ])
  assert.match(r.markdown, /## Not found in the bank/)
  assert.match(r.markdown, /\| Date \| Counterparty \| Description \| Amount \| Document \|/)
  assert.match(r.markdown, /These costs have a document but no bank payment\. If you paid them privately, set `paid_by` so they go on a claim\./)
  assert.match(r.markdown, /documents\/paper.pdf/)
  assert.match(r.markdown, /Together \*\*20,81\*\*/)
  assert.equal(r.data.waiting_cents, 581)
})

test("claims candidates need bank data and coverage, and include the first bank date", () => {
  const b = booking({ date: "2026-10-01", direction: "expense", total_cents: 101, documents: ["documents/cost.pdf"] })
  const bank = [line("2026-10-01", -100, "Bank")]
  const claims = (lines, coveredUntil) => mod(runModules(entity(lines, [b]), "2026-10-30", { coveredUntil }), "claims")
  assert.equal(claims([], "2026-10-20").data.candidates_cents, 0)
  assert.equal(claims(bank, null).data.candidates_cents, 0)
  assert.equal(claims(bank, "2026-10-08").data.candidates_cents, 101)
  assert.equal(claims(bank, "2026-10-07").data.candidates_cents, 0)
})

test("claims candidate dismissal keys change with the count or total", () => {
  const bank = [line("2026-10-01", -100, "Bank")]
  const cost = (total_cents) => booking({ date: "2026-10-01", direction: "expense", total_cents, documents: ["documents/cost.pdf"] })
  const key = (bookings) => mod(runModules(entity(bank, bookings), "2026-10-20", { coveredUntil: "2026-10-20" }), "claims").messages[0].key
  const original = key([cost(2081)])
  assert.equal(key([cost(2081)]), original)
  assert.notEqual(key([cost(2082)]), original)
  assert.notEqual(key([cost(581), cost(1500)]), original)
})

test("cash: a BTW payment of the filed form figure counts as paid, after bookings in the quarter changed", () => {
  const sale = booking({ date: "2026-08-01", direction: "income", counterparty: "Klant", total_cents: 121000, vat_cents: 21000, base_cents: 100000, btw_type: "binnenland", vat_rate: 21 })
  // Booked after filing: 35,00 BTW to deduct, so today's 5c is 175,00 while 210 was filed and paid.
  const late = booking({ date: "2026-09-01", direction: "expense", counterparty: "NL Tool", total_cents: 20167, vat_cents: 3500, base_cents: 16667, btw_type: "binnenland", vat_rate: 21 })
  const bank = [line("2026-10-26", -21000, "Belastingdienst")]
  const opts = { start: "2026-07-01", filed: { "2026-Q3": "2026-10-26" } }
  const q3 = (e) => expectedFlows(e, "2026-12-08", "2027-01-07", "2026-12-07").filter((f) => /BTW 2026-Q3/.test(f.what)).map((f) => f.cents)
  assert.deepEqual(q3(entity(bank, [sale, late], opts)), [-17500], "without the filed figure the payment is not recognised")
  assert.deepEqual(q3(entity(bank, [sale, late], { ...opts, filed_figures: { "2026-Q3": { "5c": 210 } } })), [])
})
