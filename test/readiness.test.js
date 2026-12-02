// A return is only ready when nothing outside the bookings can still change it. Found on the
// quickstart (4 Nov 2026): with eight invoices read by the model and waiting for review, and the
// bank full of payments, the report said "ready to file" with 0 to pay. Invented data.
import { test } from "node:test"
import assert from "node:assert/strict"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { spawnSync } from "node:child_process"
import { computeReturn } from "../src/btw.js"
import { renderReport } from "../src/report.js"
import { watch } from "../src/watch.js"
import { entityStatus } from "../src/dashboard.js"

const Q3 = { from: "2026-07-01", to: "2026-09-30" }
const line = (o) => ({ id: "l", date: "2026-08-14", counterparty: "Klant", amount_cents: 484000, match_status: "missing", ...o })

test("money that came in with no sales invoice booked keeps the return a draft: it may be turnover the return misses", () => {
  const r = computeReturn([], Q3, { bank: [line()] })
  assert.equal(r.final, false)
  assert.deepEqual(r.issues.map((i) => i.kind), ["unbooked_income"])
  assert.match(r.issues[0].text, /4\.840,00 came in/)
})

test("only unbooked incoming money in the quarter blocks: a matched, ignored or outgoing line, or one in another quarter, does not", () => {
  const bank = [
    line({ match_status: "matched" }),
    line({ match_status: "ignored" }),
    line({ match_status: "aggregate" }),
    line({ amount_cents: -1850 }), // a cost without a receipt: no BTW is deducted, the return is not wrong
    line({ date: "2026-10-01" }),
  ]
  assert.equal(computeReturn([], Q3, { bank }).final, true)
})

test("a document the model read and a person has not checked keeps its quarter a draft; one without a clear date keeps every quarter a draft", () => {
  assert.equal(computeReturn([], Q3, { pending: [{ date: "2026-09-08", document: "documents/a.pdf" }] }).issues[0].kind, "pending_review")
  assert.equal(computeReturn([], Q3, { pending: [{ date: "2026-10-02", document: "documents/b.pdf" }] }).final, true)
  assert.equal(computeReturn([], Q3, { pending: [{ date: "", document: "documents/c.pdf" }] }).final, false)
})

test("the report of a company with only bank lines and unread review rows is never 'ready to file'", () => {
  const dir = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "fm-ready-")), "acme")
  const fm = (...a) => {
    const r = spawnSync(process.execPath, [path.resolve("bin/fm.js"), ...a], { encoding: "utf8" })
    if (r.status !== 0) throw new Error(r.stderr || r.stdout)
    return r.stdout
  }
  fm("init", dir, "--name", "Acme B.V.", "--start", "2026-07-01", "--lang", "en")
  fs.writeFileSync(path.join(dir, "inbox", "NL00INGB0000000001_2026-07-01_2026-09-30.csv"), [
    '"Date";"Name / Description";"Account";"Counterparty";"Code";"Debit/credit";"Amount (EUR)";"Transaction type";"Notifications";"Resulting balance";"Tag"',
    '"20260930";"Klant Een B.V.";"NL00INGB0000000001";"NL00ABNA0000000004";"OV";"Credit";"4840,00";"Transfer";"Name: Klant Een B.V. Description: 2026-014";"4840,00";""',
  ].join("\n"))
  fs.mkdirSync(path.join(dir, "inbox", "review"), { recursive: true })
  fs.writeFileSync(path.join(dir, "inbox", "review", "model-read-2026-10-15.csv"),
    "date,direction,counterparty,description,invoice_number,total,vat,vat_rate,btw_type,document,due_date,status,note\n" +
    '2026-09-08,expense,Drukkerij,"Cards, 500",5521,242.00,42.00,21,binnenland,documents/d.pdf,,,"read by model; line one\nline two"\n')
  fm("run", dir, "--today", "2026-10-15")
  const report = fs.readFileSync(path.join(dir, "reports", "btw-2026-Q3.md"), "utf8")
  assert.doesNotMatch(report, /Ready to file/)
  assert.match(report, /\*\*DRAFT\.\*\* 2 open points left/)
  assert.match(report, /documents\/d\.pdf: read by the model, waiting for your check/)
})

// Found on a real Q4 2026 draft (2 Dec 2026): 46 card payments had no receipt, and the
// headline said "2 open points" with 0 voorbelasting. A missing receipt does not make the return
// wrong, so it does not block; but every surface that says how far the quarter is must count it.
test("a paid cost with no document booked is counted where the quarter's state is shown, and does not block", () => {
  const bank = [
    line({ id: "a", amount_cents: -24080, match_status: "missing" }),
    line({ id: "b", amount_cents: -1850, match_status: "attached" }),
    line({ id: "c", amount_cents: -999, match_status: "matched" }),
    line({ id: "d", amount_cents: -500, match_status: "ignored" }),
    line({ id: "e", amount_cents: -700, date: "2026-10-01" }),
  ]
  const r = computeReturn([], Q3, { bank })
  assert.equal(r.final, true)
  assert.deepEqual(r.no_document, { count: 2, cents: 25930, ids: ["a", "b"] })

  const report = renderReport({ entity: { name: "Acme" }, quarter: "2026-Q3", due: "2026-10-31", ret: r, bankLines: bank, bookings: [], today: "2026-10-15", coveredUntil: "2026-09-30", lang: "nl" })
  const head = report.split("\n").slice(0, 8).join("\n")
  assert.match(head, /\*\*Klaar om in te vullen\.\*\*/)
  assert.match(head, /\*\*2 betalingen zonder document\*\* \(259,30\)/)

  const msgs = watch({ config: { name: "Acme", start: "2026-07-01" }, bank, bookings: [] }, "2026-10-25")
  assert.ok(msgs.some((m) => /BTW return 2026-Q3 .*ready to file, 2 payment\(s\) without a document/.test(m.text)), JSON.stringify(msgs))
})

test("the dashboard names the payments without a document next to the quarter's state", () => {
  const bank = [line({ id: "a", amount_cents: -24080, match_status: "missing" })]
  const s = entityStatus({ config: { name: "Acme", start: "2026-07-01" }, bank, bookings: [], pending: [], rules: [] }, "2026-09-20")
  assert.ok(JSON.stringify(s).includes('"no_document":1'), JSON.stringify(s))
})
