// Regressions: the return, the imports and the matcher. Each test pins a mistake an outside
// review found (October 2026) that could put a wrong figure in a filed return. Invented data.
import { test } from "node:test"
import assert from "node:assert/strict"
import { computeReturn } from "../src/btw.js"
import { parseIngCsv } from "../src/import/ing.js"
import { parseBookingsCsv } from "../src/import/bookings-csv.js"
import { matchAll } from "../src/match.js"
import { watch } from "../src/watch.js"

const Q3 = { from: "2026-07-01", to: "2026-09-30" }
const sale = (o) => ({ id: "s", date: "2026-08-01", direction: "income", btw_type: "binnenland", counterparty: "K", currency: "EUR", documents: ["d"], status: "approved", vat_rate: 0, ...o })

test("a sale with BTW but a blank rate still counts its BTW: the rate comes from the amounts", () => {
  const r = computeReturn([sale({ total_cents: 12100, vat_cents: 2100, base_cents: 10000 })], Q3)
  assert.equal(r.rubrieken["1a"].btw, 2100)
  assert.equal(r["5a"], 2100)
  assert.equal(r.rubrieken["1e"].ids.length, 0)
})

test("a sale with BTW at a rate that fits neither 21% nor 9% is counted and flagged, never dropped", () => {
  const r = computeReturn([sale({ total_cents: 11500, vat_cents: 1500, base_cents: 10000 })], Q3)
  assert.equal(r["5a"], 1500)
  assert.ok(r.issues.some((i) => i.kind === "rate"))
})

test("only an approved booking makes a return final; any other status keeps it a draft", () => {
  const r = computeReturn([sale({ total_cents: 12100, vat_cents: 2100, base_cents: 10000, vat_rate: 21, status: "unclassified" })], Q3)
  assert.equal(r.final, false)
})

const HEAD = '"Date";"Name / Description";"Account";"Counterparty";"Code";"Debit/credit";"Amount (EUR)";"Transaction type";"Notifications";"Resulting balance";"Tag"'
const row = (time, bal) => `"20260630";"Bakkerij";"NL00INGB0000000001";"";"BA";"Debit";"5,00";"Payment terminal";"Card ${time}";"${bal}";""`

test("an export taken mid-day and a later full export of the same day never duplicate a payment", () => {
  const morning = parseIngCsv([HEAD, row("09:00", "95,00")].join("\n"))
  const fullDay = parseIngCsv([HEAD, row("17:00", "90,00"), row("09:00", "95,00")].join("\n"))
  // The 09:00 payment keeps its id; the 17:00 payment gets a new one.
  assert.equal(fullDay[1].id, morning[0].id)
  assert.notEqual(fullDay[0].id, morning[0].id)
})

test("the day's closing balance is the last payment of the day, whatever order the ledger is in", () => {
  const lines = parseIngCsv([HEAD, row("17:00", "10,00"), row("09:00", "9000,00")].join("\n"))
  const bookings = [{ id: "s", date: "2026-06-01", direction: "income", btw_type: "binnenland", vat_rate: 21, total_cents: 1210000, vat_cents: 210000, base_cents: 1000000, documents: ["d"], status: "approved", counterparty: "K" }]
  for (const order of [lines, [...lines].reverse()]) {
    const msgs = watch({ config: { name: "X" }, bank: order.map((l) => ({ ...l, match_status: "matched" })), bookings }, "2026-06-30")
    assert.ok(msgs.some((m) => /balance 10,00/.test(m.text)), "closing balance 10,00 must be used")
  }
})

test("two equal receipts from the same shop on the same day stay two bookings, and a re-import adds none", () => {
  const csv = [
    "date,direction,counterparty,description,total,vat,document",
    '2026-08-01,expense,Bakkerij,Koffie,"5,00","0,41",',
    '2026-08-01,expense,Bakkerij,Koffie,"5,00","0,41",',
  ].join("\n")
  const a = parseBookingsCsv(csv)
  assert.equal(new Set(a.map((b) => b.id)).size, 2)
  assert.deepEqual(parseBookingsCsv(csv).map((b) => b.id), a.map((b) => b.id))
})

test("a supplier credit note matches its refund, and never an unrelated payment of the same amount", () => {
  const books = [{ id: "cn", date: "2026-08-01", direction: "expense", counterparty: "Leverancier", description: "", total_cents: -12100 }]
  const bank = [
    { id: "out", date: "2026-08-02", amount_cents: -12100, counterparty: "Leverancier", description: "" },
    { id: "refund", date: "2026-08-03", amount_cents: 12100, counterparty: "Leverancier", description: "" },
  ]
  matchAll(bank, books, [])
  assert.equal(bank.find((l) => l.id === "refund").booking_id, "cn")
  assert.equal(bank.find((l) => l.id === "out").match_status, "missing")
})

test("an unfiled return keeps being flagged after the next quarter starts", () => {
  const msgs = watch({ config: { name: "X", start: "2026-07-01" }, bank: [], bookings: [] }, "2027-01-05")
  assert.ok(msgs.some((m) => /2026-Q3 is due 2026-10-31 \(\d+ days late\)/.test(m.text)))
})

// ---- second review round ----
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { upsert, readJsonl } from "../src/store.js"

test("a payment's place within its day is the same in every export, so the newest balance wins", () => {
  const other = `"20260629";"Oud";"NL00INGB0000000001";"";"BA";"Debit";"1,00";"Payment terminal";"x";"100,00";""`
  const quarter = parseIngCsv([HEAD, row("09:00", "95,00"), other].join("\n"))
  const september = parseIngCsv([HEAD, row("17:00", "10,00"), row("09:00", "95,00")].join("\n"))
  const nine = quarter.find((l) => l.date === "2026-06-30")
  assert.equal(nine.seq, september.find((l) => l.id === nine.id).seq)
  assert.ok(september[0].seq > nine.seq)
})

test("an own-account transfer never takes an invoice of the same amount", () => {
  const books = [{ id: "inv", date: "2026-08-01", direction: "expense", counterparty: "Leverancier", description: "", total_cents: 10000 }]
  const bank = [{ id: "t", date: "2026-08-02", amount_cents: -10000, counterparty: "Eigen rekening", description: "" }]
  const rules = [{ match: "Eigen rekening", direction: "any", btw_type: "", bank: "ignore", status: "approved", line: 2 }]
  matchAll(bank, books, rules)
  assert.equal(bank[0].match_status, "ignored")
  assert.equal(bank[0].booking_id, undefined)
})

test("importing the CSV after the PDF fills in the balances the PDF lacked, and changes nothing else", () => {
  const f = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "fm-")), "bank.jsonl")
  upsert(f, [{ id: "a", date: "2026-06-30", amount_cents: -500, counterparty: "Uit PDF", balance_after_cents: null }], { fill: ["balance_after_cents"] })
  upsert(f, [{ id: "a", date: "2026-06-30", amount_cents: -500, counterparty: "Uit CSV", balance_after_cents: 9500 }], { fill: ["balance_after_cents"] })
  const [l] = readJsonl(f)
  assert.equal(l.balance_after_cents, 9500)
  assert.equal(l.counterparty, "Uit PDF")
})

// ---- third review round ----
import { spawnSync } from "node:child_process"

const FM = path.resolve("bin/fm.js")
const fmRun = (...a) => {
  const r = spawnSync(process.execPath, [FM, ...a], { encoding: "utf8" })
  if (r.status !== 0) throw new Error(r.stderr || r.stdout)
  return r.stdout
}

test("two different invoices with the same file name both survive; the same file twice stays one", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "fm-"))
  const dir = path.join(root, "x")
  fmRun("init", dir, "--name", "X")
  fs.writeFileSync(path.join(dir, "inbox", "invoice.jpg"), "first")
  fmRun("run", dir, "--today", "2026-09-20")
  fs.writeFileSync(path.join(dir, "inbox", "invoice.jpg"), "second")
  fmRun("run", dir, "--today", "2026-09-20")
  fs.writeFileSync(path.join(dir, "inbox", "invoice.jpg"), "second")
  fmRun("run", dir, "--today", "2026-09-20")
  const docs = fs.readdirSync(path.join(dir, "documents")).sort()
  assert.deepEqual(docs, ["invoice-2.jpg", "invoice.jpg"])
  assert.equal(fs.readFileSync(path.join(dir, "documents", "invoice.jpg"), "utf8"), "first")
  assert.deepEqual(fs.readdirSync(path.join(dir, "inbox", "done")).sort(), ["invoice-2.jpg", "invoice.jpg"])
})

test("an amount TaxHacker stored as unreadable text keeps the return a draft", () => {
  const r = computeReturn([sale({ total_cents: 12100, vat_cents: 0, base_cents: 12100, vat_rate: 21, warnings: ['vat was "n/a"'] })], Q3)
  assert.equal(r.final, false)
  assert.ok(r.issues.some((i) => i.kind === "import_warning"))
})

test("a cost marked export (a sales type) is not deducted and keeps the return a draft", () => {
  const r = computeReturn([{ id: "c", date: "2026-08-01", direction: "expense", btw_type: "export", counterparty: "L", currency: "EUR", documents: ["d"], status: "approved", vat_rate: 21, total_cents: 12100, vat_cents: 2100, base_cents: 10000 }], Q3)
  assert.equal(r["5b"], 0)
  assert.equal(r.final, false)
})
