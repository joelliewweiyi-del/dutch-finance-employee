// The ledger must post each item once, agree with the BTW return and the bank, and give AFAS what its own schema asks.
import { test } from "node:test"
import assert from "node:assert/strict"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { spawnSync } from "node:child_process"
import { buildJournal, statements, crossChecks, trialBalance, balanceChain } from "../src/ledger.js"
import { toFiEntries } from "../src/afas.js"
import { computeReturn, quarterRange } from "../src/btw.js"
import { loadEntity } from "../src/entity.js"

const IBAN = "NL00QNTO0000000001"
const IBAN2 = "NL00QNTO0000000002"
const entity = (bookings, bank = [], config = {}) => ({ config: { name: "V", start: "2026-07-01", accounts: [{ bank: "qonto", iban: IBAN }], ...config }, rules: [], bookings, bank })
const bk = (o) => ({ id: o.id, date: "2026-08-10", direction: "expense", counterparty: "Shop", total_cents: 12100, vat_cents: 2100, base_cents: 10000, vat_rate: 21, btw_type: "binnenland", status: "approved", documents: ["documents/x.pdf"], ...o })
const pay = (o) => ({ account: IBAN, counterparty: "X", description: "", match_status: "missing", ...o })
const net = (t, a) => (t[a] ? t[a].debit - t[a].credit : 0)
const posted = (j, kind) => j.entries.filter((x) => (kind ? x.kind === kind : !x.kind)).map((x) => [x.journal, x.lines.map((l) => [l.account, l.cents])])

test("a Dutch purchase paid by card: cost and BTW against the creditor, then the bank pays the creditor", () => {
  const e = entity([bk({ id: "b1" })], [pay({ id: "l1", date: "2026-08-11", amount_cents: -12100, counterparty: "SHOP", match_status: "matched", booking_id: "b1" })])
  const j = buildJournal(e, { to: "2026-08-31" })
  assert.deepEqual(posted(j), [
    ["inkoop", [["4999", 10000], ["1520", 2100], ["1600", -12100]]],
    ["bank", [["1100", -12100], ["1600", 12100]]],
  ])
})

test("reverse charge: owed and deducted at once, also when the document shows BTW; cost carries what the supplier charged", () => {
  // Found by the critic on 3 Dec 2026: with BTW on the document, 1520 got it twice.
  const plain = bk({ id: "b1", btw_type: "import", vat_cents: 0, base_cents: 2500, total_cents: 2500, vat_rate: null })
  const shown = bk({ id: "b2", btw_type: "import", vat_cents: 210, base_cents: 1000, total_cents: 1210 })
  const j = buildJournal(entity([plain, shown]), { to: "2026-08-31" })
  assert.deepEqual(posted(j), [
    ["inkoop", [["4999", 2500], ["1520", 525], ["1510", -525], ["1600", -2500]]],
    ["inkoop", [["4999", 1210], ["1520", 210], ["1510", -210], ["1600", -1210]]],
  ])
  const t = trialBalance(j.entries, quarterRange("2026-Q3"))
  assert.equal(net(t, "1520"), computeReturn([plain, shown], quarterRange("2026-Q3"))["5b"])
})

test("a booking with no BTW type deducts nothing, as the return; it is named", () => {
  const e = entity([bk({ id: "b1", btw_type: "", status: "unclassified", counterparty: "Railway" })])
  const j = buildJournal(e, { to: "2026-08-31" })
  assert.deepEqual(posted(j), [["inkoop", [["4999", 12100], ["1600", -12100]]]])
  assert.ok(j.flags.some((f) => /Railway .*no BTW type, so no BTW is deducted, here or in the return/.test(f.text)))
})

test("a claim is owed to the person and its payout settles it; a matched payment that differs goes to 4900 and is named when large", () => {
  const e = entity(
    [bk({ id: "c1", btw_type: "import", vat_cents: 0, base_cents: 2500, total_cents: 2500, note: "JL-2026-001 regel 1" }), bk({ id: "b2", date: "2026-08-20", total_cents: 10000, vat_cents: 0, base_cents: 10000, btw_type: "geen" })],
    [pay({ id: "l1", date: "2026-10-06", amount_cents: -2500, description: "JL-2026-001", match_status: "aggregate", claim: "JL-2026-001" }), pay({ id: "l2", date: "2026-08-21", amount_cents: -6000, match_status: "matched", booking_id: "b2" })],
    { modules: { claims: { claim_pattern: "^(JL-\\d{4}-\\d{3})" } } },
  )
  const j = buildJournal(e, { to: "2026-10-31" })
  const t = trialBalance(j.entries, { to: "2026-10-31" })
  assert.equal(net(t, "1700"), 0, "claim settled")
  assert.equal(net(t, "1600"), 0, "creditor closed")
  assert.equal(net(t, "4900"), -4000)
  assert.ok(j.flags.some((f) => /paid 60,00 for a booking of 100,00: the difference -40,00 is on 4900 .*A part payment or a wrong link/.test(f.text)))  // A payment linked by hand to a privately paid booking settles the claim account, not the creditors.
  const own = entity([bk({ id: "c2", paid_by: "Joel" })], [pay({ id: "l3", date: "2026-08-12", amount_cents: -12100, match_status: "matched", booking_id: "c2" })])
  const t2 = trialBalance(buildJournal(own, { to: "2026-08-31" }).entries, { to: "2026-08-31" })
  assert.deepEqual([net(t2, "1700"), net(t2, "1600")], [0, 0])
})

test("a transfer between own accounts is posted once", () => {
  const e = entity([], [pay({ id: "out", date: "2026-08-01", amount_cents: -4000, counterparty_iban: IBAN2 }), pay({ id: "in", account: IBAN2, date: "2026-08-01", amount_cents: 4000, counterparty_iban: IBAN })], { accounts: [{ iban: IBAN }, { iban: IBAN2 }] })
  const t = trialBalance(buildJournal(e, { to: "2026-08-31" }).entries, { to: "2026-08-31" })
  assert.deepEqual([net(t, "1100"), net(t, "1101"), net(t, "1900")], [-4000, 4000, 0])
})

test("each ended quarter moves its BTW to 1550, which the payment clears; a payment that fits no quarter is named", () => {
  const e = entity(
    [bk({ id: "s1", direction: "income", counterparty: "Client", total_cents: 121000, vat_cents: 21000, base_cents: 100000 }), bk({ id: "b1" })],
    [pay({ id: "p1", date: "2026-10-26", amount_cents: -18900, counterparty: "Belastingdienst" }), pay({ id: "p2", date: "2026-11-02", amount_cents: -50000, counterparty: "Belastingdienst" })],
  )
  const j = buildJournal(e, { to: "2026-11-30" })
  assert.deepEqual(posted(j, "btw"), [["memoriaal", [["1500", 21000], ["1520", -2100], ["1550", -18900]]]])
  const t = trialBalance(j.entries, { to: "2026-10-31" })
  assert.deepEqual([net(t, "1500"), net(t, "1520"), net(t, "1550")], [0, 0, 0], "Q3 settled and paid")
  assert.ok(j.flags.some((f) => /2026-11-02 .*-500,00 to the Belastingdienst fits no quarter's BTW/.test(f.text)))
  assert.ok(!j.flags.some((f) => /2026-10-26/.test(f.text)))
})

test("a fixed asset from 450 euro is written off over 36 months, one entry per ended month, to the cent; a cheaper one is a cost", () => {
  const mac = bk({ id: "mac", date: "2026-10-12", counterparty: "Apple", total_cents: 172900, vat_cents: 30007, base_cents: 142893, category: "inventaris" })
  const at = (to) => buildJournal(entity([mac]), { to }).entries.filter((x) => x.kind === "depreciation")
  assert.equal(at("2026-10-30").length, 0, "October has not ended")
  assert.deepEqual(at("2026-11-30").map((x) => [x.date, x.lines[0].cents]), [["2026-10-31", 3969], ["2026-11-30", 3969]])
  const all = at("2030-12-31")
  assert.equal(all.length, 36)
  assert.equal(all.reduce((s, x) => s + x.lines[0].cents, 0), 142893)
  const mouse = bk({ id: "m", counterparty: "Apple", total_cents: 9900, vat_cents: 1718, base_cents: 8182, category: "inventaris" })
  const small = buildJournal(entity([mouse]), { to: "2026-08-31" })
  assert.equal(small.entries[0].lines[0].account, "4999")
  assert.ok(small.flags.some((f) => /inventaris below 450 euro .*a cost on 4999/.test(f.text)))
})

test("the balance sheet and profit and loss, by hand: a paid sale and an unpaid purchase in an open quarter", () => {
  const e = entity(
    [bk({ id: "s1", date: "2026-08-01", direction: "income", counterparty: "Client" }), bk({ id: "b1", total_cents: 6050, vat_cents: 1050, base_cents: 5000 })],
    [pay({ id: "l1", date: "2026-08-05", amount_cents: 12100, counterparty: "CLIENT", match_status: "matched", booking_id: "s1" })],
  )
  const s = statements(buildJournal(e, { to: "2026-08-31" }), { from: "2026-07-01", to: "2026-08-31" })
  const rows = (r) => r.map((x) => [x.account, x.cents])
  assert.deepEqual(rows(s.balance.assets), [["1100", 12100], ["1520", 1050]])
  assert.deepEqual(rows(s.balance.liabilities), [["1500", 2100], ["1600", 6050]])
  assert.deepEqual(s.balance.equity.map((x) => [x.name, x.cents]), [["Resultaat 2026", 5000]])
  assert.equal(s.pnl.result, 5000)
})

test("the BTW accounts of each quarter equal the return's 5a and 5b, on the quickstart company (1a, 3b, 4a, 4b, 5b)", () => {
  const dir = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "ledger-")), "studio")
  fs.cpSync(path.resolve("examples/quickstart/studio"), dir, { recursive: true })
  assert.equal(spawnSync("node", ["bin/fm.js", "run", dir, "--today", "2026-10-15"], { encoding: "utf8" }).status, 0, "the quickstart imports")
  const e = loadEntity(dir)
  const ret = computeReturn(e.bookings, quarterRange("2026-Q3"))
  assert.ok(ret["5a"] > 0 && ret["5b"] > 0, "the quarter has BTW both ways")
  const checks = crossChecks(e, buildJournal(e, { to: "2026-10-15" }), { to: "2026-10-15" }).filter((c) => /^BTW/.test(c.check))
  assert.deepEqual(checks.map((c) => [c.check, c.ledger, c.ok]), [["BTW 2026-Q3 5a", ret["5a"], true], ["BTW 2026-Q3 5b", ret["5b"], true]])
})

test("the bank chain: same-day lines in any order, an emptied and refilled account, a missing line, no balances", () => {
  const line = (id, date, amount, after) => pay({ id, date, amount_cents: amount, balance_after_cents: after })
  const bank = [line("a", "2026-10-01", 10000, 10000), line("c", "2026-10-02", -500, 9000), line("b", "2026-10-02", -500, 9500)]
  assert.deepEqual(balanceChain(bank), { complete: true, used: 3, closing: 9000, opening: 0 })
  // Emptied to zero and filled again: 0 is both the opening and a balance in the middle.
  const refill = [line("a", "2026-10-01", 5000, 5000), line("b", "2026-10-02", -5000, 0), line("c", "2026-10-03", 700, 700), line("d", "2026-10-04", 5000, 5700)]
  assert.equal(balanceChain(refill).complete, true)
  const gap = entity([], [bank[0], bank[1]])
  const bad = crossChecks(gap, buildJournal(gap, { to: "2026-12-31" }), { to: "2026-12-31" })[0]
  assert.equal(bad.ok, false)
  assert.match(bad.note, /do not chain line to line \(\d line\(s\) off the chain\): a bank line is missing or doubled/)
  const none = entity([], [{ ...bank[0], balance_after_cents: undefined }])
  assert.equal(crossChecks(none, buildJournal(none, { to: "2026-12-31" }), { to: "2026-12-31" })[0].ok, null)
})

// Every field against AFAS's own schema for POST /connectors/FiEntries (vendored, see the fixture's "source").
const SCHEMA = JSON.parse(fs.readFileSync(path.resolve("test/fixtures/afas-fientries-fields.json"), "utf8"))
function validate(fields, part) {
  const problems = []
  for (const r of part.required || []) if (!(r in fields)) problems.push(`${r} missing`)
  for (const [k, v] of Object.entries(fields)) {
    const def = part.properties[k]
    if (!def) problems.push(`${k} is not a field`)
    else if (def.type === "integer" ? !Number.isInteger(v) : def.type === "number" ? typeof v !== "number" : typeof v !== "string") problems.push(`${k} should be ${def.type}`)
    else if (def.maxLength && String(v).length > def.maxLength) problems.push(`${k} longer than ${def.maxLength}`)
    else if (def.enum && !def.enum.includes(v)) problems.push(`${k} not one of ${def.enum}`)
  }
  return problems
}

test("AFAS: every field fits AFAS's own schema; one payload per journal and month; entries keep their lines together", () => {
  const e = entity([bk({ id: "b1", invoice_number: "in_1UOdilHBax7L5HDf22q84ja6" }), bk({ id: "b2", date: "2026-08-12", invoice_number: "F-12" })])
  const j = buildJournal(e, { to: "2026-08-31" })
  assert.throws(() => toFiEntries(j, {}), /ledger\.afas\.unit.*administration number/)
  const { payloads, problems } = toFiEntries(j, { unit: 3, accounts: { "1600": "1610" }, vat: { binnenland21: "5" } })
  assert.deepEqual(problems, [])
  assert.deepEqual(payloads.map((p) => p.name), ["inkoop-2026-08.json"])
  const par = payloads[0].body.FiEntryPar.Element
  assert.deepEqual(validate(par.Fields, SCHEMA.header), [])
  const lines = par.Objects.FiEntries.Element.map((l) => l.Fields)
  for (const l of lines) assert.deepEqual(validate(l, SCHEMA.line), [], JSON.stringify(l))
  assert.deepEqual(lines.map((l) => [l.EnNo, l.AcNr, l.AmDe, l.AmCr, l.VaId]), [
    [1, "4999", 100, 0, "5"], [1, "1520", 21, 0, "5"], [1, "1610", 0, 121, undefined],
    [2, "4999", 100, 0, "5"], [2, "1520", 21, 0, "5"], [2, "1610", 0, 121, undefined],
  ])
  assert.equal(lines[0].InId, undefined, "an invoice number over 12 characters is not cut")
  assert.match(lines[0].Ds, /\(factuur in_1UOdilHBax7L5HDf22q84ja6\)$/)
  assert.equal(lines[3].InId, "F-12")
  assert.deepEqual(toFiEntries(j, { unit: 3 }).problems, ['no AFAS VAT code for "binnenland21": add it to ledger.afas.vat'])
  assert.throws(() => toFiEntries(j, { unit: 3, vat: { binnenland21: "1234" } }), /longer than 3/)
})

test("AFAS: the agent's depreciation goes along only when asked; AFAS may write the asset off itself", () => {
  const mac = bk({ id: "mac", date: "2026-10-12", total_cents: 172900, vat_cents: 30007, base_cents: 142893, category: "inventaris" })
  const j = buildJournal(entity([mac]), { to: "2026-11-30" })
  const names = (afas) => toFiEntries(j, { unit: 3, vat: { binnenland21: "5" }, ...afas }).payloads.map((p) => p.name)
  assert.deepEqual(names({}), ["inkoop-2026-10.json"])
  assert.deepEqual(names({ depreciation: true }), ["inkoop-2026-10.json", "memoriaal-2026-10.json", "memoriaal-2026-11.json"])  // An ended quarter: AFAS settles its own BTW, so the agent's settlement stays out unless asked (second critic, 3 Dec 2026).
  const ended = buildJournal(entity([bk({ id: "b1" })]), { to: "2026-10-31" })
  assert.equal(ended.entries.filter((x) => x.kind === "btw").length, 1)
  const out = (afas) => toFiEntries(ended, { unit: 3, vat: { binnenland21: "5" }, ...afas }).payloads.map((p) => p.name)
  assert.deepEqual(out({}), ["inkoop-2026-08.json"])
  assert.deepEqual(out({ btw_settlement: true }), ["inkoop-2026-08.json", "memoriaal-2026-09.json"])
})

test("fm journal writes the ledger page; --afas refuses while VAT codes are missing, and writes once they are there", () => {
  const dir = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "ledger-cli-")), "co")
  fs.cpSync(path.resolve("examples/quickstart/studio"), dir, { recursive: true })
  assert.equal(spawnSync("node", ["bin/fm.js", "run", dir, "--today", "2026-10-15"], { encoding: "utf8" }).status, 0, "the quickstart imports")
  const cfg = JSON.parse(fs.readFileSync(path.join(dir, "entity.json"), "utf8"))
  const out = path.join(dir, "afas")
  const journal = () => spawnSync("node", ["bin/fm.js", "journal", dir, "--to", "2026-10-15", "--afas", out], { encoding: "utf8" })
  fs.writeFileSync(path.join(dir, "entity.json"), JSON.stringify({ ...cfg, ledger: { afas: { unit: 3 } } }))
  const refused = journal()
  assert.notEqual(refused.status, 0)
  assert.match(refused.stderr, /AFAS payloads not written: no AFAS VAT code for/)
  assert.ok(fs.existsSync(path.join(dir, "reports/grootboek-2026-10-15.md")), "the ledger page is written anyway")
  assert.ok(!fs.existsSync(out))
  const codes = Object.fromEntries([...refused.stderr.matchAll(/no AFAS VAT code for "([^"]+)"/g)].map((m, i) => [m[1], String(i + 1)]))
  fs.writeFileSync(path.join(dir, "entity.json"), JSON.stringify({ ...cfg, ledger: { afas: { unit: 3, vat: codes } } }))
  const ok = journal()
  assert.equal(ok.status, 0, ok.stderr)
  assert.match(ok.stdout, /## Balans per 2026-10-15/)
  assert.ok(fs.readdirSync(out).some((f) => /^(inkoop|verkoop|bank)-2026-\d\d\.json$/.test(f)))
})
