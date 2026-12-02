// The ledger must balance, agree with the BTW return and the bank, and give AFAS what its spec asks.
import { test } from "node:test"
import assert from "node:assert/strict"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { spawnSync } from "node:child_process"
import { buildJournal, statements, crossChecks, trialBalance } from "../src/ledger.js"
import { toFiEntries } from "../src/afas.js"
import { computeReturn, quarterRange } from "../src/btw.js"
import { loadEntity } from "../src/entity.js"

const IBAN = "NL00QNTO0000000001"
const entity = (bookings, bank = [], config = {}) => ({ config: { name: "V", start: "2026-07-01", accounts: [{ bank: "qonto", iban: IBAN }], ...config }, rules: [], bookings, bank })
const bk = (o) => ({ id: o.id, date: "2026-08-10", direction: "expense", counterparty: "Shop", total_cents: 12100, vat_cents: 2100, base_cents: 10000, vat_rate: 21, btw_type: "binnenland", documents: ["documents/x.pdf"], ...o })
const net = (t, a) => (t[a] ? t[a].debit - t[a].credit : 0)

test("a Dutch purchase paid by card: cost and BTW against the creditor, then the bank pays the creditor", () => {
  const e = entity([bk({ id: "b1" })], [{ id: "l1", account: IBAN, date: "2026-08-11", amount_cents: -12100, counterparty: "SHOP", match_status: "matched", booking_id: "b1" }])
  const j = buildJournal(e, { to: "2026-09-30" })
  assert.deepEqual(j.entries.map((x) => [x.journal, x.lines.map((l) => [l.account, l.cents])]), [
    ["inkoop", [["4999", 10000], ["1520", 2100], ["1600", -12100]]],
    ["bank", [["1100", -12100], ["1600", 12100]]],
  ])
  const t = trialBalance(j.entries, { to: "2026-09-30" })
  assert.equal(net(t, "1600"), 0, "paid")
})

test("reverse charge: the BTW is owed and deducted at once; a claim is owed to the person and its payout settles it", () => {
  const e = entity(
    [bk({ id: "b1", btw_type: "import", vat_cents: 0, base_cents: 2500, total_cents: 2500, vat_rate: null, note: "JL-2026-001 regel 1" })],
    [{ id: "l1", account: IBAN, date: "2026-10-06", amount_cents: -2500, counterparty: "J LIEW", description: "JL-2026-001", match_status: "aggregate", claim: "JL-2026-001" }],
    { modules: { claims: { claim_pattern: "^(JL-\\d{4}-\\d{3})" } } },
  )
  const j = buildJournal(e, { to: "2026-12-31" })
  assert.deepEqual(j.entries[0].lines.map((l) => [l.account, l.cents]), [["4999", 2500], ["1520", 525], ["1510", -525], ["1700", -2500]])
  assert.deepEqual(j.entries[1].lines.map((l) => [l.account, l.cents]), [["1100", -2500], ["1700", 2500]])
})

test("a payment without a document waits on Vraagposten and is named; a payment to the Belastingdienst settles BTW", () => {
  const e = entity([], [
    { id: "l1", account: IBAN, date: "2026-11-09", amount_cents: -34470, counterparty: "EUROSTAR", match_status: "missing" },
    { id: "l2", account: IBAN, date: "2026-10-26", amount_cents: -138300, counterparty: "Belastingdienst ", match_status: "missing" },
  ])
  const j = buildJournal(e, { to: "2026-12-31" })
  assert.deepEqual(j.entries.map((x) => x.lines[1].account), ["1550", "1900"])
  assert.ok(j.flags.some((f) => /1 bank line\(s\) have no document: they wait on 1900 Vraagposten \(-344,70\)/.test(f.text)))
})

test("a fixed asset is written off over 36 months, one entry per ended month, to the cent", () => {
  const e = entity([bk({ id: "mac", date: "2026-10-12", counterparty: "Apple", total_cents: 172900, vat_cents: 30007, base_cents: 142893, category: "inventaris" })])
  const at = (to) => buildJournal(e, { to }).entries.filter((x) => x.journal === "memoriaal")
  assert.equal(at("2026-10-30").length, 0, "October has not ended")
  assert.deepEqual(at("2026-11-30").map((x) => [x.date, x.lines[0].cents]), [["2026-10-31", 3969], ["2026-11-30", 3969]])
  const all = at("2030-12-31")
  assert.equal(all.length, 36)
  assert.equal(all.reduce((s, x) => s + x.lines[0].cents, 0), 142893)
  assert.equal(buildJournal(e, { to: "2026-10-12" }).entries[0].lines[0].account, "0210")
})

test("the BTW accounts of each quarter equal the return's 5a and 5b, on the quickstart company (1a, 3b, 4a, 4b, 5b)", () => {
  const dir = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "ledger-")), "studio")
  fs.cpSync(path.resolve("examples/quickstart/studio"), dir, { recursive: true })
  assert.equal(spawnSync("node", ["bin/fm.js", "run", dir, "--today", "2026-10-15"], { encoding: "utf8" }).status, 0, "the quickstart imports")
  const e = loadEntity(dir)
  const j = buildJournal(e, { to: "2026-10-15" })
  const r = quarterRange("2026-Q3")
  const ret = computeReturn(e.bookings, r)
  assert.ok(ret["5a"] > 0 && ret["5b"] > 0, "the quarter has BTW both ways")
  const t = trialBalance(j.entries, r)
  assert.equal(-(net(t, "1500") + net(t, "1510")), ret["5a"], "5a")
  assert.equal(net(t, "1520"), ret["5b"], "5b")
  assert.equal(statements(j, { from: "2026-07-01", to: "2026-10-15" }).balanced, true)
  assert.ok(crossChecks(e, j, { to: "2026-10-15" }).filter((c) => /^BTW/.test(c.check)).every((c) => c.ok))
})

test("the bank check follows the bank's own balances; a missing line breaks the chain and is reported", () => {
  const line = (id, date, amount, after) => ({ id, account: IBAN, date, amount_cents: amount, balance_after_cents: after, counterparty: "X", match_status: "missing" })
  const bank = [line("a", "2026-10-01", 10000, 10000), line("c", "2026-10-02", -500, 9000), line("b", "2026-10-02", -500, 9500)]
  const e = entity([], bank)
  const ok = crossChecks(e, buildJournal(e, { to: "2026-12-31" }), { to: "2026-12-31" })[0]
  assert.deepEqual([ok.ledger, ok.source, ok.ok], [9000, 9000, true], "same-day lines in any order")
  const gap = entity([], [bank[0], bank[1]])
  const bad = crossChecks(gap, buildJournal(gap, { to: "2026-12-31" }), { to: "2026-12-31" })[0]
  assert.equal(bad.ok, false)
  assert.match(bad.note, /do not chain line to line \(\d line\(s\) off the chain\): a bank line is missing or doubled/)
  const noBalances = entity([], [{ ...bank[0], balance_after_cents: undefined }])
  assert.equal(crossChecks(noBalances, buildJournal(noBalances, { to: "2026-12-31" }), { to: "2026-12-31" })[0].ok, null)
})

test("AFAS: one FiEntryPar per journal and month in the spec's shape, balanced, with its limits kept", () => {
  const e = entity([bk({ id: "b1", invoice_number: "in_1UOdilHBax7L5HDf22q84ja6" }), bk({ id: "b2", date: "2026-09-02", invoice_number: "F-12" })])
  const j = buildJournal(e, { to: "2026-12-31" })
  assert.throws(() => toFiEntries(j, {}), /ledger\.afas\.unit.*administration number/)
  const { payloads, problems } = toFiEntries(j, { unit: 3, accounts: { "1600": "1610" }, vat: {} })
  assert.deepEqual(payloads.map((p) => p.name), ["inkoop-2026-08.json", "inkoop-2026-09.json"])
  const par = payloads[0].body.FiEntryPar.Element
  assert.deepEqual(par.Fields, { Year: 2026, Peri: 8, UnId: 3, JoCo: "10" })
  const lines = par.Objects.FiEntries.Element.map((l) => l.Fields)
  assert.deepEqual(lines.map((l) => [l.VaAs, l.AcNr, l.AmDe, l.AmCr]), [["1", "4999", "100.00", "0"], ["1", "1520", "21.00", "0"], ["1", "1610", "0", "121.00"]])
  assert.equal(lines[0].InId, undefined, "an invoice number over 12 characters is not cut")
  assert.match(lines[0].Ds, /\(factuur in_1UOdilHBax7L5HDf22q84ja6\)$/)
  assert.equal(payloads[1].body.FiEntryPar.Element.Objects.FiEntries.Element[0].Fields.InId, "F-12")
  assert.deepEqual(problems, ['no AFAS VAT code for "binnenland21": add it to ledger.afas.vat'])
  const mapped = toFiEntries(j, { unit: 3, vat: { binnenland21: "5" } })
  assert.equal(mapped.payloads[0].body.FiEntryPar.Element.Objects.FiEntries.Element[0].Fields.VaId, "5")
  assert.deepEqual(mapped.problems, [])
})

test("fm journal writes the ledger page; with --afas the payloads, and says what is not ready", () => {
  const dir = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "ledger-cli-")), "co")
  fs.cpSync(path.resolve("examples/quickstart/studio"), dir, { recursive: true })
  const cfg = JSON.parse(fs.readFileSync(path.join(dir, "entity.json"), "utf8"))
  fs.writeFileSync(path.join(dir, "entity.json"), JSON.stringify({ ...cfg, ledger: { afas: { unit: 3 } } }))
  assert.equal(spawnSync("node", ["bin/fm.js", "run", dir, "--today", "2026-10-15"], { encoding: "utf8" }).status, 0, "the quickstart imports")
  const out = path.join(dir, "afas")
  const r = spawnSync("node", ["bin/fm.js", "journal", dir, "--to", "2026-10-15", "--afas", out], { encoding: "utf8" })
  assert.equal(r.status, 0, r.stderr)
  assert.match(r.stdout, /## Balans per 2026-10-15/)
  assert.match(r.stdout, /Balans in evenwicht: ja/)
  assert.ok(fs.existsSync(path.join(dir, "reports/grootboek-2026-10-15.md")))
  assert.ok(fs.readdirSync(out).some((f) => /^(inkoop|verkoop|bank)-2026-\d\d\.json$/.test(f)))
  assert.match(r.stderr, /not ready: no AFAS VAT code/)
})
