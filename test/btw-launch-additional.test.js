import { test } from "node:test"
import assert from "node:assert/strict"
import { computeReturn } from "../src/btw.js"
import { toForm } from "../src/form.js"

const Q3 = { from: "2026-07-01", to: "2026-09-30" }
const booking = (overrides = {}) => ({
  id: "invented-invoice",
  date: "2026-08-14",
  direction: "income",
  counterparty: "Fictional Customer",
  description: "Export of goods",
  currency: "EUR",
  status: "approved",
  btw_type: "export",
  vat_rate: 0,
  base_cents: 13579,
  vat_cents: 0,
  total_cents: 13579,
  documents: ["documents/invented.pdf"],
  ...overrides,
})

// Spec: a declared rate contradicted by a cost's amounts keeps the return a draft.
test("contradictory cost rates cannot authorize deductions or self-assessment", () => {
  for (const type of [
    "binnenland", "verlegd", "import", "icl_verwerving",
  ]) {
    for (const sign of [1, -1]) {
      for (const [rate, vat] of [[21, 900], [9, 2100]]) {
        const ret = computeReturn([
          booking({
            direction: "expense",
            description: "Invented purchase",
            btw_type: type,
            vat_rate: rate,
            base_cents: sign * 10000,
            vat_cents: sign * vat,
            total_cents: sign * (10000 + vat),
          }),
        ], Q3)

        const label = `${type}, ${rate}%, sign ${sign}`
        assert.equal(ret.final, false, label)
        assert.ok(
          ret.issues.some((issue) =>
            issue.kind === "rate" && issue.id === "invented-invoice"),
          label,
        )
      }
    }
  }
})

// Spec: Dutch input BTW and negative corrections affect 5b by their exact signed cents.
test("domestic deductions preserve signed cents and aggregate before rounding", () => {
  for (const sign of [1, -1]) {
    const rows = [1, 2].map((number) => booking({
      id: `invented-cost-${number}`,
      direction: "expense",
      description: "Invented purchase",
      btw_type: "binnenland",
      vat_rate: 21,
      base_cents: sign * 1050,
      vat_cents: sign * 221,
      total_cents: sign * 1271,
    }))
    const ret = computeReturn(rows, Q3)

    assert.equal(ret.final, true)
    assert.equal(ret["5a"], 0)
    assert.equal(ret["5b"], sign * 442)
    assert.equal(ret["5c"], -sign * 442)
    assert.deepEqual(ret["5b_ids"], rows.map((row) => row.id))
    for (const box of Object.values(ret.rubrieken))
      assert.deepEqual(box.ids, [])

    const deduction = Math.ceil(sign * 442 / 100)
    assert.deepEqual(toForm(ret), {
      rows: [],
      "5a": 0,
      "5b": deduction,
      "5c": -deduction,
    })
  }
})

// Spec: foreign VAT, non-deductible Dutch VAT and outside-scope amounts never enter 5b.
test("excluded costs and their credits cannot create deductions", () => {
  for (const type of ["buitenlandse_btw", "niet_aftrekbaar", "geen"]) {
    for (const sign of [1, -1]) {
      const vat = type === "geen" ? 0 : sign * 221
      const ret = computeReturn([
        booking({
          direction: "expense",
          description: "Invented excluded cost",
          btw_type: type,
          vat_rate: type === "geen" ? 0 : 21,
          base_cents: sign * 1050,
          vat_cents: vat,
          total_cents: sign * 1050 + vat,
        }),
      ], Q3)

      assert.equal(ret.final, true, `${type}, sign ${sign}`)
      assert.equal(ret["5a"], 0)
      assert.equal(ret["5b"], 0)
      assert.equal(ret["5c"], 0)
      assert.deepEqual(ret["5b_ids"], [])
      assert.deepEqual(toForm(ret), {
        rows: [], "5a": 0, "5b": 0, "5c": 0,
      })
    }
  }
})
