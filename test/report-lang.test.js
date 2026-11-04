// The English report: the same return as the Dutch one, in other words. A translation that
// changed a figure, a box or the draft state would mislead someone who files from it. Invented data.
import { test } from "node:test"
import assert from "node:assert/strict"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { spawnSync } from "node:child_process"
import { computeReturn } from "../src/btw.js"
import { renderReport } from "../src/report.js"

const Q3 = { from: "2026-07-01", to: "2026-09-30" }
const b = (o) => ({ date: "2026-08-01", currency: "EUR", status: "approved", documents: ["documents/x.pdf"], ...o })
const bookings = [
  b({ id: "s1", direction: "income", counterparty: "Klant", btw_type: "binnenland", vat_rate: 21, total_cents: 121000, vat_cents: 21000, base_cents: 100000 }),
  b({ id: "c1", direction: "expense", counterparty: "Cloudco", btw_type: "import", total_cents: 2000, vat_cents: 0, base_cents: 2000 }),
  b({ id: "c2", direction: "expense", counterparty: "Drukker", btw_type: "binnenland", vat_rate: 21, total_cents: 12100, vat_cents: 2100, base_cents: 10000 }),
]
const base = { entity: { name: "V", btw_id: "NL000000000B01" }, quarter: "2026-Q3", due: "2026-10-31", bookings, bankLines: [{ date: "2026-09-30", match_status: "missing", counterparty: "Winkel", amount_cents: -500 }], today: "2026-10-06" }

// Every figure in a report, in order: amounts, dates, box codes and counts. A rate inside a box's
// name ("at 21%") is a label, not a figure.
const figures = (text) => text.replace(/\d+%/g, "").match(/\b\d[\d.,-]*\b|\b[1-5][a-e]\b/g)

test("the English report carries exactly the figures and boxes of the Dutch one", () => {
  const ret = computeReturn(bookings, Q3)
  const nl = renderReport({ ...base, ret })
  const en = renderReport({ ...base, ret, lang: "en" })
  assert.deepEqual(figures(en), figures(nl))
  assert.match(en, /^# BTW return 2026-Q3/)
  assert.match(en, /\| 5c \| \*\*To pay\*\* \|/)
  assert.doesNotMatch(en, /Rubriek|Omzet|Te betalen|CONCEPT/)
})

test("the English report keeps every draft state: a translation never says ready when Dutch says draft", () => {
  const draft = computeReturn([...bookings, b({ id: "u", direction: "expense", counterparty: "Nieuw", btw_type: "", total_cents: 100, vat_cents: 0, base_cents: 100 })], Q3)
  assert.match(renderReport({ ...base, ret: draft, lang: "en" }), /\*\*DRAFT\.\*\* 1 open point left/)
  const ret = computeReturn(bookings, Q3)
  assert.match(renderReport({ ...base, ret, lang: "en", today: "2026-09-15" }), /\*\*DRAFT\.\*\* The quarter runs until 2026-09-30/)
  assert.match(renderReport({ ...base, ret, lang: "en", bankLines: [{ date: "2026-08-01" }] }), /\*\*DRAFT\.\*\* The bank data runs until 2026-08-01/)
  assert.match(renderReport({ ...base, ret, lang: "en" }), /\*\*Ready to file\.\*\*/)
})

test("an unknown report language fails loud instead of falling back to Dutch", () => {
  assert.throws(() => renderReport({ ...base, ret: computeReturn([], Q3), lang: "de" }), /"nl" or "en"/)
})

test("fm init --lang en makes every later run write English reports", () => {
  const dir = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "fm-lang-")), "acme")
  const fm = (...a) => {
    const r = spawnSync(process.execPath, [path.resolve("bin/fm.js"), ...a], { encoding: "utf8" })
    if (r.status !== 0) throw new Error(r.stderr || r.stdout)
    return r.stdout
  }
  fm("init", dir, "--name", "Acme B.V.", "--lang", "en", "--start", "2026-07-01")
  assert.equal(JSON.parse(fs.readFileSync(path.join(dir, "entity.json"), "utf8")).lang, "en")
  fm("run", dir, "--today", "2026-08-01")
  assert.match(fs.readFileSync(path.join(dir, "reports", "btw-2026-Q3.md"), "utf8"), /^# BTW return 2026-Q3 — Acme B\.V\./)
  // --lang nl on one report overrides the company's setting.
  assert.match(fm("report", dir, "--quarter", "2026-Q3", "--lang", "nl", "--today", "2026-08-01"), /^# BTW-aangifte/)
})
