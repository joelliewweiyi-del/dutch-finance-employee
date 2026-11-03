// The intake folder: one place to drop documents for every company. Invented companies only.
import { test } from "node:test"
import assert from "node:assert/strict"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { routeByText, routeIntake } from "../src/agent/intake.js"
import { runAgent } from "../src/agent/run.js"

const ALFA = { name: "Alfa B.V.", kvk: "12345678", btw_id: "NL111111111B01", accounts: [{ bank: "ing", iban: "NL11INGB0000000011" }] }
const BETA = { name: "Beta Holding B.V.", kvk: "87654321", btw_id: "NL222222222B01", accounts: [] }
const companies = [{ dir: "alfa", config: ALFA }, { dir: "beta", config: BETA }]

/** A books folder with two companies and the given files in intake/. */
function books(files, config = {}) {
  const dir = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "fm-intake-")), "books")
  for (const [id, c] of [["alfa", ALFA], ["beta", BETA]]) {
    fs.mkdirSync(path.join(dir, "entities", id), { recursive: true })
    fs.writeFileSync(path.join(dir, "entities", id, "entity.json"), JSON.stringify({ ...c, start: "2026-01-01" }))
  }
  fs.mkdirSync(path.join(dir, "intake"), { recursive: true })
  for (const [f, t] of Object.entries(files)) fs.writeFileSync(path.join(dir, "intake", f), t)
  fs.writeFileSync(path.join(dir, "finance.config.json"), JSON.stringify({ models: { provider: "none" }, ...config }))
  return dir
}

test("an identifier in the text decides: BTW id, KvK or IBAN, whatever the layout", () => {
  assert.equal(routeByText("Factuur aan: klant, btw nr NL 1111.11111 B01, bedrag 100", companies).dir, "alfa")
  assert.equal(routeByText("Debtor KvK 8765 4321. Amount due: 50 EUR. Thank you.", companies).dir, "beta")
  assert.equal(routeByText("Please pay to NL11 INGB 0000 0000 11 within 14 days of this invoice.", companies).dir, "alfa")
})

test("a name alone is enough when it is the only sign; the legal form does not matter", () => {
  assert.equal(routeByText("Invoice for BETA HOLDING BV, Amsterdam, for consultancy in May.", companies).dir, "beta")
})

test("a document that names two of the companies stays with a person: it may belong in both books", () => {
  const r = routeByText("Alfa B.V. (NL111111111B01) invoices Beta Holding B.V. (NL222222222B01) for services.", companies)
  assert.equal(r.dir, null)
  assert.match(r.reason, /names Alfa B\.V\. and Beta Holding B\.V\./)
})

test("routing moves the file into the company's documents; an unknown document stays in intake", () => {
  const dir = books({
    "a.txt": "Invoice to Alfa B.V., NL111111111B01, total 121,00 EUR, date 2026-05-01.",
    "b.txt": "Receipt from a shop with no company on it at all. Total 12,00 EUR. Thank you!",
  })
  const r = routeIntake({ dir, config: {}, entities: ["alfa", "beta"].map((d) => path.join(dir, "entities", d)) })
  assert.deepEqual(r.routed.map((x) => [x.file, x.company, x.by]), [["a.txt", "alfa", "code: 1 identifier(s)"]])
  assert.ok(fs.existsSync(path.join(dir, "entities/alfa/documents/a.txt")))
  assert.deepEqual(r.left.map((x) => x.file), ["b.txt"])
  assert.ok(fs.existsSync(path.join(dir, "intake/b.txt")), "never lost: a person places it")
})

test("the model chooses only when code finds nothing, and only between the companies in the books", () => {
  const asked = []
  const model = { ask: (p) => (asked.push(p), /bakery/i.test(p) ? '{"company": 2, "reason": "addressed to Beta"}' : '{"company": 7}') }
  const dir = books({
    "bakery.txt": "Bakery receipt for the office party, paid by card, 45,00 EUR including 9% BTW.",
    "odd.txt": "Something that fits no company at all, written on a napkin, total 3,00 EUR.",
    "both.txt": "Alfa B.V. and Beta Holding B.V. agree on the following terms of service.",
  })
  const r = routeIntake({ dir, config: {}, entities: ["alfa", "beta"].map((d) => path.join(dir, "entities", d)) }, { model })
  assert.deepEqual(r.routed.map((x) => [x.file, x.company]), [["bakery.txt", "beta"]])
  assert.match(r.routed[0].by, /^model: addressed to Beta/)
  assert.deepEqual(r.left.map((x) => x.file).sort(), ["both.txt", "odd.txt"], "a number outside the list is no answer")
  assert.equal(asked.length, 2, "the document naming two companies never goes to the model")
  assert.match(asked[0], /1\. Alfa B\.V\.\n2\. Beta Holding B\.V\./)
})

test("the daily run routes the intake first and tells the person what it could not place", async () => {
  const dir = books({ "a.txt": "Invoice to Alfa B.V., NL111111111B01, 121,00 EUR.", "x.txt": "A note without any company name on it, 3,00 EUR total." })
  const r = await runAgent(dir, { today: "2026-06-10", readSecret: () => null })
  assert.ok(r.summary.some((s) => /intake: a\.txt -> alfa/.test(s)))
  assert.ok(r.messages.some((m) => /intake: 1 document\(s\) could not be placed.*x\.txt/.test(m)))
})

test("one company's identifier and another's name: it stays with a person", () => {
  const r = routeByText("Alfa B.V. NL111111111B01 invoices Beta Holding B.V. for the rent of May.", companies)
  assert.equal(r.dir, null)
  assert.match(r.reason, /names Alfa B\.V\. and Beta Holding B\.V\./)
})

test("a company chosen by the model is a judgement: its review row asks a person to confirm the company", async () => {
  const { readNewDocuments } = await import("../src/agent/read.js")
  const dir = books({
    "bakery.txt": "Bakery receipt for the office party, paid by card, 45,00 EUR including 9% BTW.",
    "named.txt": "Invoice to Alfa B.V., NL111111111B01, total 121,00 EUR, date 2026-05-01.",
  })
  const route = { ask: () => '{"company": 1, "reason": "a lunch cost"}' }
  routeIntake({ dir, config: {}, entities: ["alfa", "beta"].map((d) => path.join(dir, "entities", d)) }, { model: route })
  const read = { ask: () => JSON.stringify({ date: "2026-05-01", direction: "expense", counterparty: "Shop", total: "45.00", vat: "3.72", vat_rate: 9, btw_type: "binnenland", confidence: "high" }) }
  await readNewDocuments(path.join(dir, "entities", "alfa"), { model: read, tiers: {}, today: "2026-05-02" })
  const csv = fs.readFileSync(path.join(dir, "entities/alfa/inbox/review/model-read-2026-05-02.csv"), "utf8")
  assert.match(csv, /documents\/bakery\.txt,.*CHECK: the model chose this company \(a lunch cost\)/)
  assert.doesNotMatch(csv.split("\n").find((l) => l.includes("named.txt")), /the model chose/, "a company found by code needs no confirmation")
})
