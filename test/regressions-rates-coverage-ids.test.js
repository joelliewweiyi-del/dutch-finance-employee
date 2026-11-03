// Regressions: rates, bank coverage and import ids, found in an outside review (October 2026).
// Invented data.
import { test } from "node:test"
import assert from "node:assert/strict"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { spawnSync } from "node:child_process"
import { computeReturn } from "../src/btw.js"
import { bankCoveredUntil, watch } from "../src/watch.js"
import { ingPdfCoverage } from "../src/import/ing.js"
import { parseBookingsCsv } from "../src/import/bookings-csv.js"

test("a declared 21% that the amounts fit neither way keeps the return a draft", () => {
  // 100 + 15 BTW is 15%: not 21, not 9. Filing it in 1a would be a guess.
  const r = computeReturn([{ id: "s", date: "2026-08-01", direction: "income", counterparty: "K", currency: "EUR", btw_type: "binnenland", status: "approved", documents: ["d"], total_cents: 11500, vat_cents: 1500, base_cents: 10000, vat_rate: 21 }], { from: "2026-07-01", to: "2026-09-30" })
  assert.equal(r.final, false)
  assert.ok(r.issues.some((i) => /fit neither 21% nor 9%/.test(i.text)))
})

test("bank data counts as complete up to the statement period, even when the last line is earlier", () => {
  const bank = [{ account: "A", date: "2026-09-15" }]
  assert.equal(bankCoveredUntil({}, bank), "2026-09-15")
  assert.equal(bankCoveredUntil({ coverage: { A: "2026-09-30" } }, bank), "2026-09-30")
  // One stale account makes the whole picture incomplete.
  assert.equal(bankCoveredUntil({ coverage: { A: "2026-09-30", B: "2026-08-31" } }, bank), "2026-08-31")

  const booked = [{ id: "s", date: "2026-08-01", direction: "income", counterparty: "K", currency: "EUR", total_cents: 1210, vat_cents: 210, base_cents: 1000, btw_type: "binnenland", vat_rate: 21, status: "approved", documents: ["d"] }]
  const msg = watch({ config: { name: "V", start: "2026-07-01", coverage: { A: "2026-09-30" } }, bank, bookings: booked }, "2026-10-20").find((m) => /2026-Q3/.test(m.text)).text
  assert.match(msg, /ready to file/)
})

test("the ING PDF period is read from the statement header", () => {
  const text = "# Statement business account\nPeriod **01/07/2026 till 30/09/2026** VOORBEELD B.V. Account number **NL00 INGB 0000 0000 01**"
  assert.deepEqual(ingPdfCoverage(text), { account: "NL00INGB0000000001", until: "2026-09-30" })
  assert.equal(ingPdfCoverage("no period here"), null)
})

test("a Qonto file's covered_until is stored per account on import", () => {
  const dir = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "fm-")), "v")
  const fm = (...a) => spawnSync(process.execPath, [path.resolve("bin/fm.js"), ...a], { encoding: "utf8" })
  fm("init", dir, "--name", "V", "--start", "2026-07-01")
  const f = path.join(dir, "inbox", "qonto.json")
  fs.writeFileSync(f, JSON.stringify({ iban: "FR00QONTO", covered_until: "2026-09-30", transactions: [{ transaction_id: "t1", amount_cents: 500, side: "debit", settled_at: "2026-09-12T10:00:00Z", label: "Shop", status: "completed", currency: "EUR" }] }))
  const r = fm("import", dir, f)
  assert.equal(r.status, 0, r.stderr)
  assert.equal(JSON.parse(fs.readFileSync(path.join(dir, "entity.json"), "utf8")).coverage.FR00QONTO, "2026-09-30")
})

test("an id column keeps two identical receipts from separate files apart", () => {
  const head = "id,date,direction,counterparty,description,total"
  const a = parseBookingsCsv(`${head}\nr-1,2026-08-01,expense,Cafe,Koffie,"5,00"`)
  const b = parseBookingsCsv(`${head}\nr-2,2026-08-01,expense,Cafe,Koffie,"5,00"`)
  assert.notEqual(a[0].id, b[0].id)
  // Without the column, the same row from two files is the same receipt imported twice.
  const c = parseBookingsCsv(`date,direction,counterparty,description,total\n2026-08-01,expense,Cafe,Koffie,"5,00"`)
  const d = parseBookingsCsv(`date,direction,counterparty,description,total\n2026-08-01,expense,Cafe,Koffie,"5,00"`)
  assert.equal(c[0].id, d[0].id)
})

// Codex review round 6.
test("a 15% sale goes to 1c: 1b is the 9% rate only", () => {
  const r = computeReturn([{ id: "s", date: "2026-08-01", direction: "income", counterparty: "K", currency: "EUR", btw_type: "binnenland", status: "approved", documents: ["d"], total_cents: 11500, vat_cents: 1500, base_cents: 10000, vat_rate: 15 }], { from: "2026-07-01", to: "2026-09-30" })
  assert.equal(r.rubrieken["1c"].btw, 1500)
  assert.equal(r.rubrieken["1b"].btw, 0)
})

test("BTW on a sale typed as reverse charge, export, exempt or EU keeps the return a draft", () => {
  for (const t of ["verlegd", "export", "vrijgesteld", "icl_verwerving"]) {
    const r = computeReturn([{ id: "s", date: "2026-08-01", direction: "income", counterparty: "K", currency: "EUR", btw_type: t, status: "approved", documents: ["d"], total_cents: 12100, vat_cents: 2100, base_cents: 10000 }], { from: "2026-07-01", to: "2026-09-30" })
    assert.equal(r.final, false, t)
    assert.ok(r.issues.some((i) => i.kind === "vat_on_exempt"), t)
  }
})

test("a configured account with no data leaves the bank data incomplete", () => {
  assert.equal(bankCoveredUntil({ accounts: [{ iban: "A" }, { iban: "B" }], coverage: { A: "2026-09-30" } }, []), "")
  assert.equal(bankCoveredUntil({ accounts: [{ iban: "A" }, { iban: "" }], coverage: { A: "2026-09-30" } }, []), "2026-09-30")
})
