import { test } from "node:test"
import assert from "node:assert/strict"
import { buildJournal } from "../src/ledger.js"
import { invoiceIdOf } from "../src/afas.js"
import { planPostings } from "../src/afas-post.js"

const IBAN = "NL00QNTO0000000001"
const AFAS = { unit: 3, creditor: "50000", vat: { binnenland21: "5", geen: "0" } }
const entity = (bookings) => ({ config: { name: "V", start: "2026-07-01", accounts: [{ bank: "qonto", iban: IBAN }] }, rules: [], bookings, bank: [] })
const bk = (o) => ({ id: o.id, date: "2026-08-10", direction: "expense", counterparty: "Shop", total_cents: 12100, vat_cents: 2100, base_cents: 10000, vat_rate: 21, btw_type: "binnenland", status: "approved", invoice_number: "F-1", documents: [], ...o })
const emptyLog = () => ({ unit: null, entries: {}, versions: {}, pending: null, pending_attachment: null, history: [] })

test("two planned purchases with the same 32-bit invoice number stop the plan, even when one of them waits", () => {
  // A real collision of invoiceIdOf, found by brute force (about 80 000 hashes on average).
  const seen = new Map()
  let a, b
  for (let i = 0; !a; i++) {
    const id = `c${i}`
    const n = invoiceIdOf(id)
    if (seen.has(n)) [a, b] = [seen.get(n), id]
    else seen.set(n, id)
  }
  assert.equal(invoiceIdOf(a), invoiceIdOf(b))
  const plan = (bs) => planPostings(buildJournal(entity(bs), { to: "2026-08-31" }), AFAS, emptyLog(), { to: "2026-08" })
  assert.throws(() => plan([bk({ id: a }), bk({ id: b })]), /get the same AFAS invoice number/)
  assert.throws(() => plan([bk({ id: a }), bk({ id: b, btw_type: null })]), /get the same AFAS invoice number/)
})
