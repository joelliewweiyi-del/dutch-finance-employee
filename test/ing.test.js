// All data in these tests is invented: names, IBANs and amounts are made up.
import { test } from "node:test"
import assert from "node:assert/strict"
import { parseIngCsv, parseIngPdfText } from "../src/import/ing.js"

const CSV = [
  '"Date";"Name / Description";"Account";"Counterparty";"Code";"Debit/credit";"Amount (EUR)";"Transaction type";"Notifications";"Resulting balance";"Tag"',
  '"20260630";"Bakkerij Voorbeeld";"NL00INGB0000000001";"";"BA";"Debit";"25,50";"Payment terminal";"Card sequence no.: 001 30/06/2026 09:00 Transaction: X1 Term: T1 Value date: 30/06/2026";"974,50";""',
  '"20260630";"Bakkerij Voorbeeld";"NL00INGB0000000001";"";"BA";"Debit";"25,50";"Payment terminal";"Card sequence no.: 001 30/06/2026 08:00 Transaction: X0 Term: T1 Value date: 30/06/2026";"1000,00";""',
  '"20260629";"Klant Een BV";"NL00INGB0000000001";"NL00RABO0000000002";"OV";"Credit";"1210,00";"Transfer";"Name: Klant Een BV Description: factuur 2026-007 IBAN: NL00RABO0000000002 Value date: 29/06/2026";"1025,50";""',
].join("\r\n")

const PDF = `# Statement business account

Period **01/06/2026 till 30/06/2026** VOORBEELD B.V. Account number **NL00 INGB 0000 0000 01** Opening balance (EUR) Total in (EUR) **-184.50 1,210.00** Closing balance (EUR) Total out (EUR) **974.50 51.00**

|Date|Name / Description / Notification|Type|Amount (EUR)|
|---|---|---|---|
|30/06/2026|Bakkerij Voorbeeld Card sequence no.: 001 30/06/2026 09:00 Transaction: X1 Term: T1 Value date: 30/06/2026|Payment terminal|-25.50|
|30/06/2026|Bakkerij Voorbeeld Card sequence no.: 001 30/06/2026 08:00 Transaction: X0 Term: T1 Value date: 30/06/2026|Payment terminal|-25.50|
|29/06/2026|Klant Een BV Description: factuur 2026-007 IBAN: NL00RABO0000000002 Value date: 29/06/2026|iDEAL | Wero|+1,210.00|
`

test("the CSV gives signed cents: money out is negative", () => {
  const lines = parseIngCsv(CSV)
  assert.equal(lines.length, 3)
  assert.equal(lines[0].amount_cents, -2550)
  assert.equal(lines[2].amount_cents, 121000)
  assert.equal(lines[2].date, "2026-06-29")
  assert.equal(lines[0].balance_after_cents, 97450)
})

test("two equal payments on one day are two lines, not one: a duplicate must never be merged away", () => {
  const lines = parseIngCsv(CSV)
  assert.notEqual(lines[0].id, lines[1].id)
})

test("the CSV and the PDF of the same statement give the same ids, so importing both never double books", () => {
  const a = parseIngCsv(CSV).map((l) => l.id)
  const b = parseIngPdfText(PDF).map((l) => l.id)
  assert.deepEqual(a, b)
})

test("the PDF keeps a type that contains a pipe, and the counterparty name", () => {
  const lines = parseIngPdfText(PDF)
  assert.equal(lines[2].type, "iDEAL | Wero")
  assert.equal(lines[2].counterparty, "Klant Een BV")
  assert.equal(lines[2].counterparty_iban, "NL00RABO0000000002")
})

test("a PDF whose lines do not add up to its printed totals is refused: a misread page must not enter the ledger", () => {
  const broken = PDF.replace("|+1,210.00|", "|+1,200.00|")
  assert.throws(() => parseIngPdfText(broken), /does not add up/)
})

test("the Dutch CSV header works too", () => {
  const nl = CSV.replace(
    '"Date";"Name / Description";"Account";"Counterparty";"Code";"Debit/credit";"Amount (EUR)";"Transaction type";"Notifications";"Resulting balance";"Tag"',
    '"Datum";"Naam / Omschrijving";"Rekening";"Tegenrekening";"Code";"Af Bij";"Bedrag (EUR)";"Mutatiesoort";"Mededelingen";"Saldo na mutatie";"Tag"',
  ).replace(/"Debit"/g, '"Af"').replace(/"Credit"/g, '"Bij"')
  const lines = parseIngCsv(nl)
  assert.equal(lines[0].amount_cents, -2550)
  assert.equal(lines[2].amount_cents, 121000)
})

test("the PDF's closing balance lands on the last transaction, the same line where the CSV shows it", () => {
  const pdf = parseIngPdfText(PDF)
  const csv = parseIngCsv(CSV)
  assert.deepEqual(pdf.filter((l) => l.balance_after_cents !== null).map((l) => [l.id, l.balance_after_cents]), [[csv[0].id, csv[0].balance_after_cents]])
})
