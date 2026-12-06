import { test } from "node:test"
import assert from "node:assert/strict"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { buildJournal } from "../src/ledger.js"
import { planPostings, sendPlan, readLog } from "../src/afas-post.js"
import { preflightAttachments, sendAttachments } from "../src/afas-docs.js"

const IBAN = "NL00QNTO0000000001"
const AFAS = { unit: 3, creditor: "50000", vat: { binnenland21: "5", geen: "0" }, attachments: { subject_type: 7 } }
const entity = (bookings, bank = []) => ({ config: { name: "V", start: "2026-07-01", accounts: [{ bank: "qonto", iban: IBAN }] }, rules: [], bookings, bank })
const bk = (o) => ({ id: o.id, date: "2026-08-10", direction: "expense", counterparty: "Shop", total_cents: 12100, vat_cents: 2100, base_cents: 10000, vat_rate: 21, btw_type: "binnenland", status: "approved", invoice_number: "F-1", documents: [], ...o })
const fakeAfas = () => {
  const calls = []
  return { calls, async post(c) { calls.push(c); return c === "KnSubject" ? { results: { KnSubject: { SbId: calls.length } } } : { results: { FiEntryPar: { EnNo: String(calls.length) } } } } }
}

test("a document listed twice on one booking goes to AFAS once", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "afas-rv-"))
  fs.mkdirSync(path.join(dir, "documents"))
  fs.writeFileSync(path.join(dir, "documents/f.pdf"), "%PDF f")
  const file = path.join(dir, "afas", "posted.json")
  const client = fakeAfas()
  const log = readLog(file)
  const j = buildJournal(entity([bk({ id: "b1", documents: ["documents/f.pdf", "documents/f.pdf"] })]), { to: "2026-08-31" })
  const plan = planPostings(j, AFAS, log, { to: "2026-08" })
  const docs = preflightAttachments(j, AFAS, log, { to: "2026-08", dir, plan })
  assert.equal((await sendPlan(plan, { client, file, log, unit: 3, held: new Set() })).failed, null)
  const u = await sendAttachments(docs, { client, file, log, afas: AFAS })
  assert.equal(u.failed, null)
  assert.equal(client.calls.filter((c) => c === "KnSubject").length, 1, "one file, one dossier item")
  assert.equal(new Set(docs.items.map((a) => a.tag)).size, docs.items.length, "no two uploads share a recovery tag")
})
