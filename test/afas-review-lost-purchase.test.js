import { test } from "node:test"
import assert from "node:assert/strict"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { buildJournal } from "../src/ledger.js"
import { invoiceIdOf } from "../src/afas.js"
import { planPostings, sendPlan, readLog, settlePending } from "../src/afas-post.js"

const IBAN = "NL00QNTO0000000001"
const AFAS = { unit: 3, creditor: "50000", vat: { binnenland21: "5", geen: "0" } }
const entity = (bookings, bank = []) => ({ config: { name: "V", start: "2026-07-01", accounts: [{ bank: "qonto", iban: IBAN }] }, rules: [], bookings, bank })
const bk = (o) => ({ id: o.id, date: "2026-08-10", direction: "expense", counterparty: "Shop", total_cents: 12100, vat_cents: 2100, base_cents: 10000, vat_rate: 21, btw_type: "binnenland", status: "approved", invoice_number: "F-1", documents: [], ...o })
const paid = (o) => ({ account: IBAN, counterparty: "Shop", description: "", match_status: "matched", ...o })
const linesOf = (it) => it.body.FiEntryPar.Element.Objects.FiEntries.Element.map((l) => l.Fields)

test("a purchase whose answer was lost keeps its creditor invoice number when settled, so its payment still clears it", async () => {
  const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "afas-rv-")), "afas", "posted.json")
  const e = entity([bk({ id: "b1" })], [paid({ id: "l1", date: "2026-08-20", amount_cents: -12100, booking_id: "b1" })])
  const j = buildJournal(e, { to: "2026-08-31" })
  const log = readLog(file)
  const plan = planPostings(j, AFAS, log, { to: "2026-08" })
  assert.deepEqual(plan.items.map((i) => i.voucher), ["b1", "l1"])
  const lost = { async post() { throw new TypeError("fetch failed") } }
  const r = await sendPlan(plan, { client: lost, file, log, unit: 3, held: new Set() })
  assert.equal(r.failed.unknown, true)

  const again = readLog(file)
  assert.equal(again.pending.invoice_id, invoiceIdOf("b1"), "the pending mark keeps the invoice number")
  assert.equal(settlePending(again, new Set(["b1"])).booked, true)
  assert.equal(again.entries.b1.invoice_id, invoiceIdOf("b1"))
  const next = planPostings(j, AFAS, again, { to: "2026-08" })
  assert.deepEqual([next.items.map((i) => i.voucher), next.unchanged], [["l1"], 1])
  const payable = linesOf(next.items[0]).find((l) => l.AcNr === "50000")
  assert.deepEqual([payable?.VaAs, payable?.InId], ["3", invoiceIdOf("b1")], "the payment names the settled purchase's invoice")
})
