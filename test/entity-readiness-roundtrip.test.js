import { test } from "node:test"
import assert from "node:assert/strict"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { initEntity, loadEntity, readPending, saveLedger } from "../src/entity.js"
import { computeReturn } from "../src/btw.js"

const Q3 = { from: "2026-07-01", to: "2026-09-30" }
const csv = (rows) => rows.map((row) => row.map((value) =>
  `"${String(value).replace(/"/g, '""')}"`).join(",")).join("\r\n") + "\r\n"

// Spec: review loaders preserve CSV commas, quotes and embedded line breaks without phantom rows.
test("review CSV fields round-trip through readPending and loadEntity", (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "fm-review-roundtrip-"))
  t.after(() => fs.rmSync(root, { recursive: true, force: true }))
  const dir = path.join(root, "fictional")
  const p = initEntity(dir, { name: "Fictional Entity", start: Q3.from })
  assert.deepEqual(readPending(p), [])
  assert.deepEqual(loadEntity(dir).pending, [])

  const review = path.join(p.inbox, "review")
  fs.mkdirSync(review)
  const document = 'documents/invoice, "copy"\nsecond line.pdf'
  fs.writeFileSync(path.join(review, "a.csv"), csv([
    ["note", "document", "date", "description"],
    ['checked "twice", still pending\r\nanother note', document, Q3.from, "first"],
    ["outside quarter", "documents/later.pdf", "2026-10-01", "second"],
  ]))
  fs.writeFileSync(path.join(review, "b.csv"), csv([
    ["date", "note", "document"],
    [Q3.to, "last day", "documents/last.pdf"],
    ["", "unknown date", ""],
  ]))
  fs.writeFileSync(path.join(review, "c.csv"), "description\r\nno date or document\r\n")
  fs.writeFileSync(path.join(review, "ignored.txt"), "not,csv\n")
  fs.writeFileSync(path.join(review, "empty.csv"), "")

  const expected = [
    { date: Q3.from, document },
    { date: "2026-10-01", document: "documents/later.pdf" },
    { date: Q3.to, document: "documents/last.pdf" },
    { date: "", document: "b.csv" },
    { date: "", document: "c.csv" },
  ]
  assert.deepEqual(readPending(p), expected)
  const loaded = loadEntity(dir)
  assert.deepEqual(loaded.pending, expected)
  assert.deepEqual(loaded.bookings, [])
  const ret = computeReturn(loaded.bookings, Q3, loaded)
  assert.equal(ret.final, false)
  assert.deepEqual(ret.issues.map(({ kind, id }) => ({ kind, id })), [
    { kind: "pending_review", id: document },
    { kind: "pending_review", id: "documents/last.pdf" },
    { kind: "pending_review", id: "b.csv" },
    { kind: "pending_review", id: "c.csv" },
  ])

  fs.unlinkSync(path.join(review, "a.csv"))
  fs.unlinkSync(path.join(review, "b.csv"))
  fs.unlinkSync(path.join(review, "c.csv"))
  const reloaded = loadEntity(dir)
  assert.deepEqual(reloaded.pending, [])
  assert.equal(computeReturn(reloaded.bookings, Q3, reloaded).final, true)
})

// Spec: entity loaders and ledger saves preserve cents and cannot mix another company's data.
test("colliding ledger IDs and review filenames remain isolated across entity round-trips", (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "fm-entity-isolation-"))
  t.after(() => fs.rmSync(root, { recursive: true, force: true }))
  const dirs = [path.join(root, "one"), path.join(root, "two")]
  dirs.forEach((dir, i) => initEntity(dir, {
    name: `Fictional Entity ${i}`, start: Q3.from,
  }))

  for (const [i, dir] of dirs.entries()) {
    const entity = loadEntity(dir)
    entity.bank = [{
      id: "same-bank-id", date: Q3.from, account: `invented-account-${i}`,
      counterparty: "Fictional Customer",
      amount_cents: i === 0 ? 13579 : -24681,
      match_status: "missing",
    }]
    entity.bookings = [{
      id: "same-booking-id", date: Q3.to, direction: "income",
      counterparty: "Fictional Customer", currency: "EUR",
      status: "approved", btw_type: "binnenland", vat_rate: 21,
      base_cents: i === 0 ? 10000 : -20000,
      vat_cents: i === 0 ? 2100 : -4200,
      total_cents: i === 0 ? 12100 : -24200,
      documents: [],
    }]
    saveLedger(entity)
    const review = path.join(entity.p.inbox, "review")
    fs.mkdirSync(review)
    fs.writeFileSync(path.join(review, "same.csv"), csv([
      ["document", "date"],
      [`documents/entity-${i}.pdf`, i === 0 ? Q3.from : "2026-10-01"],
    ]))
    const reloaded = loadEntity(dir)
    assert.deepEqual(reloaded.bank, entity.bank)
    assert.deepEqual(reloaded.bookings, entity.bookings)
    saveLedger(reloaded)
    assert.deepEqual(loadEntity(dir), reloaded)
  }

  const first = loadEntity(dirs[0])
  const second = loadEntity(dirs[1])
  const firstReturn = computeReturn(first.bookings, Q3, first)
  const secondReturn = computeReturn(second.bookings, Q3, second)
  assert.equal(firstReturn["5a"], 2100)
  assert.equal(secondReturn["5a"], -4200)
  assert.deepEqual(firstReturn.issues.map((issue) => issue.kind),
    ["unbooked_income", "pending_review"])
  assert.equal(secondReturn.final, true)

  const secondBefore = structuredClone(second)
  first.bank = []
  first.bookings = []
  saveLedger(first)
  fs.unlinkSync(path.join(first.p.inbox, "review", "same.csv"))
  assert.deepEqual(loadEntity(dirs[1]), secondBefore)
  assert.deepEqual(loadEntity(dirs[0]).pending, [])
  assert.throws(() => loadEntity(path.join(root, "not-an-entity")), /not an entity folder/)
})
