// All data invented.
import { test } from "node:test"
import assert from "node:assert/strict"
import { computeReturn } from "../src/btw.js"
import { toForm } from "../src/form.js"

const bk = (o) => ({ date: "2026-08-01", counterparty: "X", currency: "EUR", documents: ["d"], status: "approved", ...o })

test("the form gets whole euros rounded in your favour: owed BTW down, deductible BTW up", () => {
  const ret = computeReturn(
    [
      bk({ id: "s", direction: "income", btw_type: "binnenland", vat_rate: 21, total_cents: 121099, vat_cents: 21017, base_cents: 100082 }),
      bk({ id: "c", direction: "expense", btw_type: "binnenland", vat_rate: 21, total_cents: 1210, vat_cents: 210, base_cents: 1000 }),
      bk({ id: "c2", direction: "expense", btw_type: "binnenland", vat_rate: 21, total_cents: 1211, vat_cents: 201, base_cents: 1010 }),
    ],
    { from: "2026-07-01", to: "2026-09-30" },
  )
  const f = toForm(ret)
  assert.deepEqual(f.rows, [{ rubriek: "1a", omzet: 1000, btw: 210 }]) // 210,17 owed -> 210
  assert.equal(f["5b"], 5) // 4,11 deductible -> 5
  assert.equal(f["5c"], 205)
})

test("reverse charge stays neutral on the form: the 4a line rounds down, its deduction rounds up", () => {
  const ret = computeReturn([bk({ id: "i", direction: "expense", btw_type: "import", total_cents: 1050, vat_cents: 0, base_cents: 1050 })], { from: "2026-07-01", to: "2026-09-30" })
  const f = toForm(ret)
  assert.equal(f.rows[0].btw, 2) // 2,21 -> 2
  assert.equal(f["5b"], 3) // 2,21 -> 3
  assert.equal(f["5c"], -1) // the rounding works for you, never against you
})
