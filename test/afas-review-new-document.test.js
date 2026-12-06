import { test } from "node:test"
import assert from "node:assert/strict"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { buildJournal } from "../src/ledger.js"
import { invoiceIdOf } from "../src/afas.js"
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

async function run(e, dir, file, client) {
  const log = readLog(file)
  const j = buildJournal(e, { to: "2026-08-31" })
  const plan = planPostings(j, AFAS, log, { to: "2026-08" })
  const docs = preflightAttachments(j, AFAS, log, { to: "2026-08", dir, plan })
  assert.equal((await sendPlan(plan, { client, file, log, unit: 3, held: new Set() })).failed, null)
  const u = await sendAttachments(docs, { client, file, log, afas: AFAS })
  assert.equal(u.failed, null)
  return { plan, docs }
}

test("a second PDF on a posted purchase uploads only that PDF and leaves the entry alone", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "afas-rv-"))
  fs.mkdirSync(path.join(dir, "documents"))
  fs.writeFileSync(path.join(dir, "documents/a.pdf"), "%PDF a")
  fs.writeFileSync(path.join(dir, "documents/b.pdf"), "%PDF b")
  const file = path.join(dir, "afas", "posted.json")
  const client = fakeAfas()
  await run(entity([bk({ id: "b1", documents: ["documents/a.pdf"] })]), dir, file, client)
  assert.deepEqual(client.calls, ["FiEntries", "KnSubject"])
  const second = await run(entity([bk({ id: "b1", documents: ["documents/a.pdf", "documents/b.pdf"] })]), dir, file, client)
  assert.deepEqual([second.plan.items.length, second.plan.unchanged], [0, 1], "no reversal, no new version")
  assert.deepEqual(second.docs.items.map((a) => a.document), ["documents/b.pdf"])
  assert.deepEqual(client.calls, ["FiEntries", "KnSubject", "KnSubject"])
  const log = readLog(file)
  assert.equal(log.entries.b1.version, 1)
  assert.deepEqual(Object.keys(log.entries.b1.attachments).sort(), ["documents/a.pdf", "documents/b.pdf"])
  assert.ok(Object.values(log.entries.b1.attachments).every((a) => a.invoice_id === invoiceIdOf("b1")))
})
