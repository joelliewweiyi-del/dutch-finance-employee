import { test } from "node:test"
import assert from "node:assert/strict"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { buildJournal } from "../src/ledger.js"
import { invoiceIdOf } from "../src/afas.js"
import { planPostings, sendPlan, readLog } from "../src/afas-post.js"
import { preflightAttachments, sendAttachments } from "../src/afas-docs.js"
import { compareWithAfas } from "../src/afas-check.js"

const IBAN = "NL00QNTO0000000001"
const AFAS = { unit: 3, creditor: "50000", vat: { binnenland21: "5", geen: "0" }, attachments: { subject_type: 7 } }
const entity = (bookings, bank = []) => ({ config: { name: "V", start: "2026-07-01", accounts: [{ bank: "qonto", iban: IBAN }] }, rules: [], bookings, bank })
const bk = (o) => ({ id: o.id, date: "2026-08-10", direction: "expense", counterparty: "Shop", total_cents: 12100, vat_cents: 2100, base_cents: 10000, vat_rate: 21, btw_type: "binnenland", status: "approved", invoice_number: "F-1", documents: [], ...o })
const fakeAfas = () => {
  const calls = []
  return { calls, async post(c) { calls.push(c); return c === "KnSubject" ? { results: { KnSubject: { SbId: calls.length } } } : { results: { FiEntryPar: { EnNo: String(calls.length) } } } } }
}

test("a document added to a posted, unchanged invoice is uploaded even when another entry of its month waits; check and post agree", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "afas-rv-"))
  fs.mkdirSync(path.join(dir, "documents"))
  fs.writeFileSync(path.join(dir, "documents/a.pdf"), "%PDF a")
  const file = path.join(dir, "afas", "posted.json")
  const client = fakeAfas()
  const log0 = readLog(file)
  const j0 = buildJournal(entity([bk({ id: "b1" })]), { to: "2026-08-31" })
  const p0 = planPostings(j0, AFAS, log0, { to: "2026-08" })
  const d0 = preflightAttachments(j0, AFAS, log0, { to: "2026-08", dir, plan: p0 })
  assert.equal((await sendPlan(p0, { client, file, log: log0, unit: 3, held: new Set() })).failed, null)
  await sendAttachments(d0, { client, file, log: log0, afas: AFAS })

  // b1 gets its PDF; a new, untyped purchase b2 in the same month makes August wait.
  const log = readLog(file)
  const j = buildJournal(entity([bk({ id: "b1", documents: ["documents/a.pdf"] }), bk({ id: "b2", date: "2026-08-12", btw_type: null })]), { to: "2026-08-31" })
  const plan = planPostings(j, AFAS, log, { to: "2026-08" })
  assert.deepEqual([plan.items.length, plan.unchanged, plan.waiting?.from], [0, 1, "2026-08"])
  assert.ok(!plan.waiting.ids.includes("b1"), "b1 is posted and unchanged: it does not wait")
  const check = compareWithAfas(j, AFAS, [], { to: "2026-08", log })
  assert.deepEqual(check.attachments.missing, [{ id: "b1", voucher: "b1", document: "documents/a.pdf" }], "check exits 1 on it")
  const docs = preflightAttachments(j, AFAS, log, { to: "2026-08", dir, plan })
  assert.deepEqual(docs.items.map((a) => [a.id, a.document, a.invoice_id]), [["b1", "documents/a.pdf", invoiceIdOf("b1")]], "the check calls it missing and its invoice is in AFAS, so --send must upload it")
})
