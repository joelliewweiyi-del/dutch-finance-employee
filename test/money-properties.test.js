import { test } from "node:test"
import assert from "node:assert/strict"
import { parseAmount, centsFromNumber, percentOf, sum } from "../src/money.js"

// Spec: Dutch and English amount strings preserve every cent, including credit notes.
test("amount parsing round-trips signed cents in both notations", () => {
  for (let cents = -200003; cents <= 200003; cents += 137) {
    const sign = cents < 0 ? "-" : "+"
    const whole = String(Math.floor(Math.abs(cents) / 100))
    const fraction = String(Math.abs(cents) % 100).padStart(2, "0")
    const nl = whole.replace(/\B(?=(\d{3})+(?!\d))/g, ".")
    const en = whole.replace(/\B(?=(\d{3})+(?!\d))/g, ",")
    assert.equal(parseAmount(`${sign}${nl},${fraction}`), cents)
    assert.equal(parseAmount(`${sign}${en}.${fraction}`), cents)
  }
})

// Spec: JSON euro numbers become integer cents with halves rounded away from zero.
test("number conversion rounds every generated decimal half-cent symmetrically", () => {
  for (let mills = 5; mills < 100000; mills += 10) {
    const text = `${Math.floor(mills / 1000)}.${String(mills % 1000).padStart(3, "0")}`
    const expected = Math.floor((mills + 5) / 10)
    assert.equal(centsFromNumber(Number(text)), expected, text)
    assert.equal(centsFromNumber(-Number(text)), -expected, `-${text}`)
  }
  for (const value of [NaN, Infinity, -Infinity])
    assert.throws(() => centsFromNumber(value))
})

// Spec: percentage math rounds the exact cent value half away from zero.
test("rates agree with an independent integer oracle for positive and negative bases", () => {
  for (const [rate, thousandths] of [[0, 0], [9, 9000], [12.5, 12500], [21, 21000]]) {
    for (let cents = 1; cents <= 30000; cents += 17) {
      const expected = Number(
        (BigInt(cents) * BigInt(thousandths) + 50000n) / 100000n,
      )
      assert.equal(percentOf(cents, rate), expected, `${cents} at ${rate}%`)
      assert.equal(percentOf(-cents, rate), expected === 0 ? 0 : -expected,
        `-${cents} at ${rate}%`)
    }
  }
  assert.equal(percentOf(1050, 21), 221)
  assert.equal(percentOf(-1050, 21), -221)
})

// Spec: summing amounts preserves integer cents and rejects fractional-cent inputs.
test("sum preserves cancellation, mapping and order without admitting fractional cents", () => {
  const values = Array.from({ length: 1000 }, (_, i) => i * 137 - 60000)
  const expected = Number(values.reduce((total, value) => total + BigInt(value), 0n))
  assert.equal(sum(values), expected)
  assert.equal(sum([...values].reverse()), expected)
  assert.equal(sum(values.map((cents) => ({ cents })), (row) => row.cents), expected)
  assert.equal(sum([...values, ...values.map((value) => -value)]), 0)
  assert.equal(sum([]), 0)
  for (const value of [0.5, NaN, Infinity, "100", undefined])
    assert.throws(() => sum([100, value]))
})
