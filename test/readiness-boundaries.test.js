import { test } from "node:test"
import assert from "node:assert/strict"
import { computeReturn } from "../src/btw.js"
import { matchAll } from "../src/match.js"
import { entityStatus } from "../src/dashboard.js"
import { watch } from "../src/watch.js"

const Q3 = { from: "2026-07-01", to: "2026-09-30" }
const line = (o = {}) => ({
  id: "incoming",
  account: "invented-account",
  date: "2026-08-14",
  counterparty: "Fictional Transfer",
  description: "",
  amount_cents: 13579,
  match_status: "missing",
  ...o,
})

// Spec: only positive, missing bank lines within the inclusive period create unbooked_income.
test("unbooked income checks sign, match status and both period edges independently", () => {
  for (const date of ["2026-06-30", Q3.from, Q3.to, "2026-10-01"]) {
    for (const amount of [-13579, 0, 1, 13579]) {
      for (const status of ["missing", "matched", "ignored", "aggregate", "attached"]) {
        const blocks = date >= Q3.from && date <= Q3.to
          && amount > 0 && status === "missing"
        const ret = computeReturn([], Q3, {
          bank: [line({ date, amount_cents: amount, match_status: status })],
        })
        assert.equal(ret.final, !blocks, `${date} ${amount} ${status}`)
        assert.deepEqual(ret.issues.map(({ kind, id }) => ({ kind, id })),
          blocks ? [{ kind: "unbooked_income", id: "incoming" }] : [])
        assert.equal(ret["5a"], 0)
        assert.equal(ret["5b"], 0)
        assert.equal(ret["5c"], 0)
      }
    }
  }
})

// Spec: a proposed ignore rule cannot authorize excluding an incoming payment from readiness checks.
test("only an approved ignore rule clears unbooked income", () => {
  for (const status of ["proposed", "", "rejected", "approved"]) {
    const bank = [line()]
    matchAll(bank, [], [{
      match: "Fictional Transfer", direction: "any", btw_type: "",
      bank: "ignore", status, line: 2,
    }])
    const ret = computeReturn([], Q3, { bank })
    assert.equal(ret.final, status === "approved", status)
    assert.equal(ret.issues.some((issue) => issue.kind === "unbooked_income"),
      status !== "approved", status)
  }
})

// Spec: pending review blocks its inclusive period; an unclear date blocks every quarter.
test("pending dates include the edges and unclear dates cannot escape review", () => {
  for (const date of [
    "", undefined, null, "unknown", "2026-7-1", "2026-07-01T00:00:00Z",
    "2026-00-15", "2026-13-01", "2026-02-30", "2025-02-29",
  ]) {
    for (const quarter of ["2026-Q1", "2026-Q2", "2026-Q3", "2026-Q4"]) {
      const number = Number(quarter.at(-1))
      const from = `2026-${String(number * 3 - 2).padStart(2, "0")}-01`
      const to = ["2026-03-31", "2026-06-30", "2026-09-30", "2026-12-31"][number - 1]
      const ret = computeReturn([], { from, to }, {
        pending: [{ date, document: "documents/pending.pdf" }],
      })
      assert.equal(ret.final, false, `${String(date)} in ${quarter}`)
      assert.deepEqual(ret.issues.map((issue) => issue.kind), ["pending_review"])
    }
  }
  for (const date of ["2026-06-30", Q3.from, Q3.to, "2026-10-01"]) {
    const ret = computeReturn([], Q3, {
      pending: [{ date, document: "documents/edge.pdf" }],
    })
    const blocks = date >= Q3.from && date <= Q3.to
    assert.equal(ret.final, !blocks, date)
    assert.equal(ret.issues.length, blocks ? 1 : 0, date)
  }
})

// Spec: review metadata cannot approve a document while its row remains in inbox/review.
test("an approved-looking review row still blocks the return", () => {
  const ret = computeReturn([], Q3, {
    pending: [{
      date: Q3.from, document: "documents/read.pdf",
      status: "approved", note: "checked twice",
    }],
  })
  assert.equal(ret.final, false)
  assert.deepEqual(ret.issues.map(({ kind, id }) => ({ kind, id })), [
    { kind: "pending_review", id: "documents/read.pdf" },
  ])
})

// Spec: dashboard and deadline notifications include each new readiness blocker.
test("each readiness blocker independently prevents ready-to-file output", () => {
  for (const kind of ["unbooked_income", "pending_review"]) {
    const entity = {
      config: {
        name: "Fictional Entity",
        start: Q3.from,
        coverage: { "invented-account": Q3.to },
      },
      rules: [],
      bookings: [],
      bank: [line({ match_status: kind === "unbooked_income" ? "missing" : "ignored" })],
      pending: kind === "pending_review"
        ? [{ date: Q3.to, document: "documents/read.pdf" }] : [],
    }
    const status = entityStatus(entity, "2026-10-20")
    assert.equal(status.final, false)
    assert.equal(status.ready, false)
    assert.equal(status.open_points, 1)
    assert.deepEqual(status.issue_kinds, { [kind]: 1 })
    const notice = watch(entity, "2026-10-20")
      .find((message) => /BTW return 2026-Q3/.test(message.text))
    assert.ok(notice)
    assert.doesNotMatch(notice.text, /ready to file/)
    assert.match(notice.text, /1 open item\(s\)/)
  }
})
