import { test } from "node:test"
import assert from "node:assert/strict"
import { computeReturn, quarterRange } from "../src/btw.js"
import { toForm } from "../src/form.js"

const Q3 = { from: "2026-07-01", to: "2026-09-30" }
const booking = (o = {}) => ({
  id: "invoice",
  date: "2026-08-14",
  direction: "income",
  counterparty: "Fictional Customer",
  currency: "EUR",
  status: "approved",
  btw_type: "binnenland",
  vat_rate: 21,
  base_cents: 10000,
  vat_cents: 2100,
  total_cents: 12100,
  documents: ["documents/invented.pdf"],
  ...o,
})
const roundedVat = (base, rate) => {
  const magnitude = Number(
    (BigInt(Math.abs(base)) * BigInt(rate) + 50n) / 100n,
  )
  return base < 0 ? -magnitude : magnitude
}

// Spec: 1a, 1b and 1c retain signed turnover and invoice BTW to the cent.
test("domestic sales and credit notes enter exactly their rate's box", () => {
  for (const [rate, code] of [[21, "1a"], [9, "1b"], [15, "1c"]]) {
    for (const base of [1050, 2079, 13579, -1050, -2079, -13579]) {
      const vat = roundedVat(base, rate)
      const ret = computeReturn([booking({
        base_cents: base, vat_cents: vat, total_cents: base + vat, vat_rate: rate,
      })], Q3)
      assert.equal(ret.final, true, `${base} at ${rate}%`)
      assert.equal(ret.rubrieken[code].omzet, base)
      assert.equal(ret.rubrieken[code].btw, vat)
      assert.deepEqual(ret.rubrieken[code].lines, [
        { id: "invoice", omzet: base, btw: vat },
      ])
      for (const [other, box] of Object.entries(ret.rubrieken))
        if (other !== code) assert.deepEqual(box.ids, [])
      assert.equal(ret["5a"], vat)
      assert.equal(ret["5b"], 0)
      assert.equal(ret["5c"], vat)
    }
  }
})

// Spec: domestic 0% and reverse-charge sales use 1e; EU business sales use 3b.
test("turnover-only supplies and their credit notes carry no Dutch BTW", () => {
  for (const [type, code] of [
    ["binnenland", "1e"], ["verlegd", "1e"], ["icl_verwerving", "3b"],
  ]) {
    for (const base of [13579, -13579]) {
      const ret = computeReturn([booking({
        btw_type: type, vat_rate: 0,
        base_cents: base, vat_cents: 0, total_cents: base,
      })], Q3)
      assert.equal(ret.final, true)
      assert.equal(ret.rubrieken[code].omzet, base)
      assert.equal(ret.rubrieken[code].btw, 0)
      assert.deepEqual(Object.entries(ret.rubrieken)
        .filter(([, box]) => box.ids.length).map(([key]) => key), [code])
      assert.equal(ret["5a"], 0)
      assert.equal(ret["5b"], 0)
      assert.equal(ret["5c"], 0)
    }
  }
})

// Spec: exempt sales are declared on no box, including negative corrections.
test("vrijgesteld turnover never reaches the return or form", () => {
  for (const base of [13579, -13579]) {
    const ret = computeReturn([booking({
      btw_type: "vrijgesteld", vat_rate: 0,
      base_cents: base, vat_cents: 0, total_cents: base,
    })], Q3)
    assert.equal(ret.final, true)
    for (const box of Object.values(ret.rubrieken)) {
      assert.equal(box.omzet, 0)
      assert.equal(box.btw, 0)
      assert.deepEqual(box.ids, [])
      assert.deepEqual(box.lines, [])
    }
    assert.deepEqual(toForm(ret), { rows: [], "5a": 0, "5b": 0, "5c": 0 })
  }
})

// Spec: 2a, 4a and 4b self-assess at the booking rate, default to 21%, and deduct the same BTW.
test("reverse charge preserves signed cents and remains neutral before form rounding", () => {
  for (const [type, code] of [
    ["verlegd", "2a"], ["import", "4a"], ["icl_verwerving", "4b"],
  ]) {
    for (const rate of [undefined, null, "", 9, 21]) {
      for (const base of [1050, 2079, -1050, -2079]) {
        const vat = roundedVat(base, rate || 21)
        const ret = computeReturn([booking({
          direction: "expense", btw_type: type, vat_rate: rate,
          base_cents: base, vat_cents: 0, total_cents: base,
        })], Q3)
        assert.equal(ret.final, true)
        assert.equal(ret.rubrieken[code].omzet, base)
        assert.equal(ret.rubrieken[code].btw, vat)
        assert.deepEqual(ret.rubrieken[code].lines, [
          { id: "invoice", omzet: base, btw: vat },
        ])
        assert.equal(ret["5a"], vat)
        assert.equal(ret["5b"], vat)
        assert.equal(ret["5c"], 0)
        assert.deepEqual(ret["5b_ids"], ["invoice"])
      }
    }
  }
})

// Spec: every readiness violation keeps the return a draft despite otherwise approved data.
test("invalid classifications, approval, currency, totals and documents block filing", () => {
  const cases = [
    [{ btw_type: "" }, "unclassified"],
    [{ btw_type: "invented_type" }, "bad_type"],
    ...[undefined, "", "rejected", "reviewed", "APPROVED"].map(
      (status) => [{ status }, "not_approved"],
    ),
    [{ status: "proposed" }, "proposed"],
    [{ currency: "USD" }, "currency"],
    [{ total_cents: 12102 }, "sum"],
    [{ total_cents: 12098 }, "sum"],
    [{ vat_rate: 9 }, "rate"],
    [{ direction: "expense", documents: [] }, "no_document"],
    [{
      direction: "expense",
      documents_missing: ["documents/invented.pdf"],
    }, "no_document"],
    ...["import", "buitenlandse_btw", "niet_aftrekbaar"].map(
      (btw_type) => [{ btw_type }, "bad_type"],
    ),
    [{ direction: "expense", btw_type: "export" }, "bad_type"],
    ...["verlegd", "export", "vrijgesteld", "icl_verwerving"].map(
      (btw_type) => [{ btw_type }, "vat_on_exempt"],
    ),
  ]
  for (const [patch, kind] of cases) {
    const ret = computeReturn([booking(patch)], Q3)
    assert.equal(ret.final, false, JSON.stringify(patch))
    assert.ok(ret.issues.some((issue) => issue.kind === kind),
      `${JSON.stringify(patch)} must report ${kind}`)
  }
  for (const difference of [-1, 0, 1])
    assert.equal(computeReturn([booking({
      total_cents: 12100 + difference,
    })], Q3).final, true)
})

// Spec: a declared rate contradicted by the amounts cannot produce a final return.
test("material rate discrepancies within the implied-rate tolerance still block filing", () => {
  for (const sign of [1, -1]) {
    const ret = computeReturn([booking({
      base_cents: sign * 100000,
      vat_cents: sign * 21400,
      total_cents: sign * 121400,
    })], Q3)
    assert.equal(ret.final, false)
    assert.ok(ret.issues.some((issue) => issue.kind === "rate"))
  }
})

// Spec: bookings count by invoice date, including both period edges.
test("booking period selection includes the first and last day only", () => {
  const rows = ["2026-06-30", Q3.from, Q3.to, "2026-10-01"].map(
    (date, i) => booking({ id: `invoice-${i}`, date }),
  )
  const ret = computeReturn(rows, Q3)
  assert.equal(ret.bookings, 2)
  assert.deepEqual(ret.rubrieken["1a"].ids, ["invoice-1", "invoice-2"])
  assert.equal(ret.rubrieken["1a"].omzet, 20000)
  assert.equal(ret["5a"], 4200)
})

// Spec: all quarter ranges and payment deadlines remain correct across leap years and year boundaries.
test("quarters partition ordinary, leap and century years with the proper deadlines", () => {
  for (const year of [2024, 2026, 2028, 2100, 2400]) {
    const expected = [
      [`${year}-01-01`, `${year}-03-31`, `${year}-04-30`],
      [`${year}-04-01`, `${year}-06-30`, `${year}-07-31`],
      [`${year}-07-01`, `${year}-09-30`, `${year}-10-31`],
      [`${year}-10-01`, `${year}-12-31`, `${year + 1}-01-31`],
    ]
    expected.forEach(([from, to, due], i) => {
      assert.deepEqual(quarterRange(`${year}-Q${i + 1}`), { from, to, due })
    })
    const leap = year % 4 === 0 && (year % 100 !== 0 || year % 400 === 0)
    const days = expected.reduce((total, [from, to]) =>
      total + (Date.parse(to) - Date.parse(from)) / 86400000 + 1, 0)
    assert.equal(days, leap ? 366 : 365)
  }
  for (const value of ["2026-Q0", "2026-Q5", "2026-Q01", "26-Q1", "2026-Q1x"])
    assert.throws(() => quarterRange(value))
})

// Spec: signed boxes round in the taxpayer's favour; 5a and 5c derive from rounded box totals.
test("form rounding handles every cent remainder for positive and negative boxes", () => {
  const owed = ["1a", "1b", "1c", "2a", "4a", "4b"]
  for (let cents = -299; cents <= 299; cents++) {
    const ret = computeReturn([], Q3)
    for (const code of [...owed, "1e", "3b"])
      ret.rubrieken[code] = {
        omzet: cents, btw: owed.includes(code) ? cents : 0,
        ids: [code], lines: [{ id: code, omzet: cents, btw: cents }],
      }
    ret["5b"] = cents
    const before = structuredClone(ret)
    const form = toForm(ret)
    assert.equal(form.rows.length, 8)
    for (const row of form.rows) {
      assert.equal(row.omzet, Math.floor(cents / 100))
      assert.equal(row.btw, owed.includes(row.rubriek)
        ? Math.floor(cents / 100) : null)
    }
    assert.equal(form["5a"], 6 * Math.floor(cents / 100))
    assert.equal(form["5b"], Math.ceil(cents / 100))
    assert.equal(form["5c"], form["5a"] - form["5b"])
    assert.deepEqual(ret, before)
  }
})

// Spec: whole-euro rounding happens after aggregating each box, not per invoice.
test("splitting the same turnover into invoices does not change the filed figures", () => {
  const split = computeReturn([
    booking({ id: "a", base_cents: 150, vat_cents: 32, total_cents: 182 }),
    booking({ id: "b", base_cents: 150, vat_cents: 32, total_cents: 182 }),
  ], Q3)
  const combined = computeReturn([
    booking({ base_cents: 300, vat_cents: 64, total_cents: 364 }),
  ], Q3)
  assert.deepEqual(toForm(split), toForm(combined))
  assert.deepEqual(toForm(split).rows, [{ rubriek: "1a", omzet: 3, btw: 0 }])
})
