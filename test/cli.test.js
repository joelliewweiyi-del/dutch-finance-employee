// End to end through the command line, on an invented company in a temp folder.
import { test } from "node:test"
import assert from "node:assert/strict"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { spawnSync } from "node:child_process"

const FM = path.resolve("bin/fm.js")

function fm(...a) {
  const r = spawnSync(process.execPath, [FM, ...a], { encoding: "utf8" })
  if (r.status !== 0) throw new Error(r.stderr || r.stdout)
  return r.stdout
}

const BANK = [
  '"Date";"Name / Description";"Account";"Counterparty";"Code";"Debit/credit";"Amount (EUR)";"Transaction type";"Notifications";"Resulting balance";"Tag"',
  '"20260915";"Klant Een BV";"NL00INGB0000000001";"NL00RABO0000000002";"OV";"Credit";"1210,00";"Transfer";"Name: Klant Een BV Description: 2026-001";"1185,00";""',
  '"20260905";"Cloudco Inc";"NL00INGB0000000001";"";"BA";"Debit";"20,00";"Payment terminal";"Card sequence no.: 001";"-25,00";""',
  '"20260903";"Onbekende Winkel";"NL00INGB0000000001";"";"BA";"Debit";"5,00";"Payment terminal";"Card sequence no.: 001";"-5,00";""',
].join("\n")

const BOOKINGS = [
  "date,direction,counterparty,description,invoice_number,total,vat,vat_rate,btw_type,document,due_date",
  "2026-09-01,income,Klant Een BV,Advies september,2026-001,\"1210,00\",\"210,00\",21,binnenland,documents/2026-001.pdf,2026-09-30",
  "2026-09-05,expense,Cloudco Inc,Hosting,CC-9,\"20,00\",0,,,documents/cc-9.pdf,",
].join("\n")

test("a full run: import the inbox, classify, match, report, and a second run changes nothing", () => {
  const dir = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "fm-")), "voorbeeld")
  fm("init", dir, "--name", "Voorbeeld B.V.", "--btw", "NL000000000B01", "--start", "2026-07-01")
  fs.writeFileSync(path.join(dir, "rules.csv"), "match,direction,btw_type,vat_rate,bank,category,status,note\nCloudco,expense,import,,match,,approved,US hosting\n")
  fs.writeFileSync(path.join(dir, "inbox", "bank.csv"), BANK)
  fs.writeFileSync(path.join(dir, "inbox", "bookings.csv"), BOOKINGS)
  for (const d of ["2026-001.pdf", "cc-9.pdf"]) fs.writeFileSync(path.join(dir, "documents", d), "invented")

  const out = JSON.parse(fm("run", dir, "--today", "2026-10-20"))
  assert.equal(out.imported.length, 2)
  assert.ok(out.imported.every((i) => !i.error))
  assert.deepEqual(out.match, { matched: 2, missing: 1 })

  const q3 = out.reports.find((r) => r.quarter === "2026-Q3")
  // 210,00 owed on the sale; the US hosting nets to zero (4,20 in 4a and in 5b).
  assert.equal(q3["5c"], 21000)
  assert.equal(q3.final, true)
  const text = fs.readFileSync(q3.file, "utf8")
  assert.match(text, /\| 1a \|.*\| 1\.000,00 \| 210,00 \|/)
  assert.match(text, /\| 4a \|.*\| 20,00 \| 4,20 \|/)
  assert.match(text, /Onbekende Winkel/)
  // The detail line shows the self-assessed 4,20, not the 0,00 printed on the US invoice.
  assert.match(text, /\| 2026-09-05 \| Cloudco Inc \| CC-9 \| 20,00 \| 4,20 \|/)

  // The deadline is 11 days away, so the watch list speaks up.
  assert.ok(out.messages.some((m) => m.level === "act" && /2026-Q3 is due 2026-10-31/.test(m.text)))

  const before = ["bank.jsonl", "bookings.jsonl"].map((f) => fs.readFileSync(path.join(dir, "ledger", f), "utf8"))
  fs.copyFileSync(path.join(dir, "inbox", "done", "bank.csv"), path.join(dir, "inbox", "bank-again.csv"))
  const again = JSON.parse(fm("run", dir, "--today", "2026-10-20"))
  assert.equal(again.imported[0].added, 0)
  const after = ["bank.jsonl", "bookings.jsonl"].map((f) => fs.readFileSync(path.join(dir, "ledger", f), "utf8"))
  assert.deepEqual(after, before)
})

test("a booking no rule knows keeps the return a draft and is reported as unknown", () => {
  const dir = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "fm-")), "voorbeeld")
  fm("init", dir, "--name", "Voorbeeld B.V.")
  fs.writeFileSync(path.join(dir, "inbox", "bookings.csv"), BOOKINGS)
  const out = JSON.parse(fm("run", dir, "--today", "2026-09-20"))
  assert.equal(out.unknown_counterparties[0].counterparty, "Cloudco Inc")
  assert.equal(out.reports.find((r) => r.quarter === "2026-Q3").final, false)
})

test("a file the machine cannot read stays in the inbox and is reported, the rest still runs", () => {
  const dir = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "fm-")), "voorbeeld")
  fm("init", dir, "--name", "Voorbeeld B.V.")
  fs.writeFileSync(path.join(dir, "inbox", "weird.txt"), "hello")
  fs.writeFileSync(path.join(dir, "inbox", "bank.csv"), BANK)
  const out = JSON.parse(fm("run", dir, "--today", "2026-09-20"))
  assert.ok(out.imported.find((i) => i.file.endsWith("weird.txt")).error)
  assert.ok(fs.existsSync(path.join(dir, "inbox", "weird.txt")))
  assert.equal(out.bank_lines, 3)
})

test("an unpaid client invoice is flagged only when the bank data reaches past its due date", async () => {
  const { watch } = await import("../src/watch.js")
  const inv = { id: "i1", direction: "income", due_date: "2026-09-25", total_cents: 877250, invoice_number: "2026-002", counterparty: "Klant", date: "2026-09-11", btw_type: "binnenland", vat_cents: 152250, base_cents: 725000, vat_rate: 21, status: "approved" }
  const cfg = { name: "Voorbeeld" }
  // No bank data at all: we cannot know, so we stay silent.
  assert.equal(watch({ config: cfg, bank: [], bookings: [inv] }, "2026-10-06").filter((m) => /not paid/.test(m.text)).length, 0)
  // Bank data up to 3 October and no payment: speak up.
  const bank = [{ id: "l", date: "2026-10-03", amount_cents: -100, match_status: "missing" }]
  assert.equal(watch({ config: cfg, bank, bookings: [inv] }, "2026-10-06").filter((m) => /not paid/.test(m.text)).length, 1)
})

test("missing receipts in a filed quarter stay out of the daily messages; an open quarter's do not", async () => {
  const { watch } = await import("../src/watch.js")
  const bank = [
    { id: "a", date: "2026-05-01", amount_cents: -500, counterparty: "Oud", match_status: "missing" },
    { id: "b", date: "2026-08-01", amount_cents: -700, counterparty: "Nieuw", match_status: "missing" },
  ]
  const msgs = watch({ config: { name: "X", filed: { "2026-Q2": "2026-07-20" } }, bank, bookings: [] }, "2026-08-20")
  const m = msgs.find((x) => /no document/.test(x.text))
  assert.match(m.text, /^X: 1 bank line/)
  assert.match(m.text, /Nieuw/)
})

test("agent state stays in the inbox while a bank CSV is imported without errors", () => {
  const dir = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "fm-")), "voorbeeld")
  fm("init", dir, "--name", "Voorbeeld B.V.")
  const state = { "placed.jsonl": '{"document":"documents/scan.png","by":"model"}\n', "read-failures.json": '{"documents/scan.png":{"count":2,"last":"2026-10-19","error":"no JSON"}}\n' }
  for (const [file, text] of Object.entries(state)) fs.writeFileSync(path.join(dir, "inbox", file), text)
  fs.writeFileSync(path.join(dir, "inbox", "bank.csv"), BANK)
  const out = JSON.parse(fm("run", dir, "--today", "2026-10-20"))
  assert.equal(out.imported.filter((i) => i.error).length, 0)
  assert.equal(out.imported.length, 1)
  assert.equal(out.bank_lines, 3)
  assert.ok(fs.existsSync(path.join(dir, "inbox", "done", "bank.csv")))
  for (const [file, text] of Object.entries(state)) {
    assert.equal(fs.readFileSync(path.join(dir, "inbox", file), "utf8"), text)
    assert.equal(fs.existsSync(path.join(dir, "inbox", "done", file)), false)
  }
})
