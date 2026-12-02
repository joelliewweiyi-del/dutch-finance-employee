// Regressions: rates, rules, the report and the dashboard. Each test pins one way a wrong figure
// could reach a filed return, or a wrong instruction a person, found in an outside review
// (October 2026). Invented data.
import { test } from "node:test"
import assert from "node:assert/strict"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { spawnSync } from "node:child_process"
import { computeReturn } from "../src/btw.js"
import { classify } from "../src/rules.js"
import { matchAll } from "../src/match.js"
import { renderReport } from "../src/report.js"
import { entityStatus, todo } from "../src/dashboard.js"
import { parseIngPdfText } from "../src/import/ing.js"

const Q3 = { from: "2026-07-01", to: "2026-09-30" }
const sale = (o) => ({ id: "s", date: "2026-08-01", direction: "income", counterparty: "K", currency: "EUR", btw_type: "binnenland", status: "approved", documents: ["d"], ...o })

test("a declared rate that the amounts contradict keeps the return a draft", () => {
  // 109 incl. 9 BTW is a 9% sale; declaring 21% would put it in 1a.
  const r1 = computeReturn([sale({ total_cents: 10900, vat_cents: 900, base_cents: 10000, vat_rate: 21 })], Q3)
  assert.equal(r1.final, false)
  assert.ok(r1.issues.some((i) => i.kind === "rate" && /imply 9%/.test(i.text)))
  // 21% declared but no BTW on the invoice.
  const r2 = computeReturn([sale({ total_cents: 10000, vat_cents: 0, base_cents: 10000, vat_rate: 21 })], Q3)
  assert.equal(r2.final, false)
})

test("a cost whose listed document is not in the folder is not deductible yet", () => {
  const cost = { id: "c", date: "2026-08-01", direction: "expense", counterparty: "S", currency: "EUR", btw_type: "binnenland", status: "approved", total_cents: 1210, vat_cents: 210, base_cents: 1000, documents: ["documents/x.pdf"], documents_missing: ["documents/x.pdf"] }
  const r = computeReturn([cost], Q3)
  assert.equal(r.final, false)
  assert.ok(r.issues.some((i) => i.kind === "no_document" && /not found/.test(i.text)))
})

test("the command line checks documents on disk, and leaves references to other systems alone", () => {
  const dir = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "fm-")), "v")
  const fm = (...a) => spawnSync(process.execPath, [path.resolve("bin/fm.js"), ...a], { encoding: "utf8" })
  fm("init", dir, "--name", "V", "--start", "2026-07-01")
  fs.writeFileSync(path.join(dir, "rules.csv"), "match,direction,btw_type,vat_rate,bank,category,status,note\nS,expense,binnenland,21,match,,approved,\n")
  fs.writeFileSync(path.join(dir, "inbox", "b.csv"), "date,direction,counterparty,description,invoice_number,total,vat,vat_rate,btw_type,document,due_date\n2026-08-01,expense,S,a,1,\"12,10\",\"2,10\",21,,documents/gone.pdf,\n2026-08-02,expense,S,b,2,\"12,10\",\"2,10\",21,,taxhacker:abc,\n")
  fm("run", dir, "--today", "2026-08-10")
  const rows = fs.readFileSync(path.join(dir, "ledger", "bookings.jsonl"), "utf8").trim().split("\n").map((l) => JSON.parse(l))
  assert.deepEqual(rows.find((b) => b.invoice_number === "1").documents_missing, ["documents/gone.pdf"])
  assert.equal(rows.find((b) => b.invoice_number === "2").documents_missing, undefined)
})

test("a rate filled in by a rule follows the rule when the rule is corrected", () => {
  const b = { id: "x", direction: "expense", counterparty: "Cloudco", btw_type: "", vat_rate: null }
  classify([b], [{ match: "Cloudco", direction: "expense", btw_type: "import", vat_rate: "21", status: "proposed", line: 2 }])
  assert.equal(b.vat_rate, 21)
  classify([b], [{ match: "Cloudco", direction: "expense", btw_type: "import", vat_rate: "9", status: "approved", line: 2 }])
  assert.equal(b.vat_rate, 9)
  assert.equal(b.status, "approved")
  // A rate the booking brought itself is never overwritten.
  const own = { id: "y", direction: "expense", counterparty: "Cloudco", btw_type: "", vat_rate: 21 }
  classify([own], [{ match: "Cloudco", direction: "expense", btw_type: "import", vat_rate: "9", status: "approved", line: 2 }])
  assert.equal(own.vat_rate, 21)
})

test("only an approved rule excuses a bank line from needing a receipt", () => {
  const line = () => ({ id: "l", date: "2026-08-01", amount_cents: -500, counterparty: "Stripe Payout", description: "" })
  const rule = (status) => [{ match: "Stripe", direction: "any", btw_type: "", bank: "ignore", status, line: 2 }]
  const a = [line()]
  matchAll(a, [], rule("proposed"))
  assert.equal(a[0].match_status, "missing")
  assert.equal(a[0].proposed_rule, "rules.csv:2")
  const b = [line()]
  matchAll(b, [], rule("approved"))
  assert.equal(b[0].match_status, "ignored")

  // The dashboard asks for the yes, and says what it clears.
  const e = { config: { name: "V", start: "2026-07-01" }, rules: rule("proposed"), bank: a, bookings: [] }
  const s = entityStatus(e, "2026-08-10")
  assert.equal(s.rules[0].bank_lines, 1)
  assert.match(todo(s, "d").find((t) => /Approve/.test(t.text)).text, /1 bank line waiting for a receipt/)
})

test("the report never says 'ready' for a running quarter or when bank data stops early", () => {
  const ret = computeReturn([], Q3)
  const base = { entity: { name: "V" }, quarter: "2026-Q3", due: "2026-10-31", ret, bookings: [] }
  assert.match(renderReport({ ...base, bankLines: [], today: "2026-09-15" }), /Het kwartaal loopt nog/)
  assert.match(renderReport({ ...base, bankLines: [{ date: "2026-08-01" }], today: "2026-10-06" }), /bankgegevens lopen tot 2026-08-01/)
  assert.match(renderReport({ ...base, bankLines: [{ date: "2026-09-30" }], today: "2026-10-06" }), /Klaar om in te vullen/)
})

test("a filed quarter's report says it is filed and never asks to file it again; what came in later is a correction", () => {
  // Bara Q3 (2 Dec 2026): filed on 26 Oct, then six documents dated in Q3 came in, and the report said "CONCEPT, fill this in".
  const late = { id: "b1", date: "2026-09-30", direction: "expense", counterparty: "Notaris", total_cents: 202369, vat_cents: 35122, btw_type: undefined }
  const ret = computeReturn([late], Q3)
  assert.ok(ret.issues.length, "the late booking is an open point")
  const base = { entity: { name: "V", filed: { "2026-Q3": "2026-10-26" } }, quarter: "2026-Q3", due: "2026-10-31", ret, bookings: [late], bankLines: [{ date: "2026-09-30" }], today: "2026-12-02" }
  const nl = renderReport(base)
  assert.match(nl, /\*\*Ingediend op 2026-10-26\.\*\* Niet opnieuw indienen\. Sinds de aangifte .*open punt.*correctie/)
  assert.doesNotMatch(nl, /CONCEPT|Vul deze aangifte pas in/)
  assert.match(renderReport({ ...base, lang: "en" }), /\*\*Filed on 2026-10-26\.\*\* Do not file it again\./)
  assert.match(renderReport({ ...base, ret: computeReturn([], Q3), bookings: [] }), /\*\*Ingediend op 2026-10-26\.\*\* Niet opnieuw indienen\.\n/, "nothing open: only the filed line")
  assert.match(renderReport({ ...base, entity: { name: "V", filed: { "2026-Q2": "2026-07-20" } } }), /CONCEPT/, "another quarter's filing does not count")
  // Badhus keeps a note, not a date: "filed 2026-10-18 14:19: 1a ...".
  assert.match(renderReport({ ...base, entity: { name: "V", filed: { "2026-Q3": "filed 2026-10-18 14:19: 5a 17.874" } } }), /\*\*Ingediend\.\*\* \(filed 2026-10-18 14:19: 5a 17\.874\) Niet opnieuw indienen\./)
})

test("the dashboard's commands name the folder that was given, not only its last part", () => {
  const e = { config: { name: "V", start: "2026-07-01" }, rules: [], bank: [], bookings: [] }
  const steps = todo(entityStatus(e, "2026-10-06"), "books/acme")
  assert.ok(steps.some((t) => t.how.includes("books/acme/inbox")))
})

test("a Dutch-layout ING PDF is refused with a message that says what to do", () => {
  assert.throws(() => parseIngPdfText("# Afschrift zakelijke rekening\nNL00INGB0000000001\n"), /Download the statement in English, or import the CSV/)
})
