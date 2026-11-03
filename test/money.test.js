// All data in these tests is invented.
import { test } from "node:test"
import assert from "node:assert/strict"
import { parseAmount, centsFromNumber, percentOf, formatEUR } from "../src/money.js"

test("amounts in Dutch and English notation give the same cents", () => {
  assert.equal(parseAmount("1.234,56"), 123456)
  assert.equal(parseAmount("1,234.56"), 123456)
  assert.equal(parseAmount("6050,00"), 605000)
  assert.equal(parseAmount("+796.73"), 79673)
  assert.equal(parseAmount("-6,050.00"), -605000)
  assert.equal(parseAmount("12.5"), 1250)
  assert.equal(parseAmount("€ 20,79"), 2079)
  assert.equal(parseAmount("1.000"), 100000)
})

test("a float from JSON converts without drift: 0.1 + 0.2 style errors never reach the ledger", () => {
  assert.equal(centsFromNumber(12.34), 1234)
  assert.equal(centsFromNumber(1.005), 101)
  assert.equal(centsFromNumber(-4.7), -470)
  assert.equal(centsFromNumber(0.1 + 0.2), 30)
})

test("21% is rounded half up on the exact value (commercial rounding), never on a float", () => {
  assert.equal(percentOf(1050, 21), 221) // 2,205 -> 2,21; float math would give 2,20
  assert.equal(percentOf(2079, 21), 437)
  assert.equal(percentOf(-1050, 21), -221)
  assert.equal(percentOf(10000, 9), 900)
})

test("formatting is Dutch", () => {
  assert.equal(formatEUR(123456789), "1.234.567,89")
  assert.equal(formatEUR(-5), "-0,05")
})
