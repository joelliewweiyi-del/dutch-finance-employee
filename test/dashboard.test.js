// The dashboard tells a person which return is next and what blocks it. All data invented.
import { test } from "node:test"
import assert from "node:assert/strict"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { spawnSync } from "node:child_process"
import { entityStatus, focusQuarter, todo } from "../src/dashboard.js"

const FM = path.resolve("bin/fm.js")
function fm(...a) {
  const r = spawnSync(process.execPath, [FM, ...a], { encoding: "utf8" })
  if (r.status !== 0) throw new Error(r.stderr || r.stdout)
  return r.stdout
}

const entity = (over = {}) => ({
  config: { name: "Voorbeeld B.V.", start: "2026-01-01", filed: {}, ...over.config },
  rules: over.rules || [],
  bank: over.bank || [],
  bookings: over.bookings || [],
})

test("the next return is the oldest unfiled quarter that has ended: a forgotten quarter is never hidden", () => {
  const e = entity({ config: { filed: { "2026-Q1": "2026-04-28" } } })
  assert.equal(focusQuarter(e, "2026-10-06"), "2026-Q2") // Q2 is late, so it comes before Q3
  e.config.filed["2026-Q2"] = "2026-07-30"
  assert.equal(focusQuarter(e, "2026-10-06"), "2026-Q3")
  e.config.filed["2026-Q3"] = "2026-10-05"
  assert.equal(focusQuarter(e, "2026-10-06"), "2026-Q4") // nothing open: the running quarter
})

test("a late quarter is a step to take, and stale bank data is the first step", () => {
  const e = entity({ config: { filed: { "2026-Q1": "x", "2026-Q2": "x" } }, bank: [{ date: "2026-06-30", amount_cents: -100, counterparty: "A", match_status: "matched" }] })
  const s = entityStatus(e, "2026-10-06")
  assert.equal(s.quarter, "2026-Q3")
  const steps = todo(s, "books/x")
  assert.match(steps[0].text, /Bank data stops on 30 Jun 2026, before 2026-Q3 ended/)
})

test("each proposed rule shows how many open points approving it clears", () => {
  const bookings = [1, 2, 3].map((i) => ({
    id: `b${i}`, date: "2026-08-0" + i, direction: "expense", counterparty: "Cloudco", currency: "EUR",
    total_cents: 1000, vat_cents: 0, base_cents: 1000, btw_type: "import", status: "proposed", rule: "rules.csv:2", documents: ["d"],
  }))
  const e = entity({ config: { filed: { "2026-Q1": "x", "2026-Q2": "x" } }, rules: [{ match: "Cloudco", direction: "expense", btw_type: "import", status: "proposed", line: 2 }], bookings })
  const s = entityStatus(e, "2026-10-06")
  assert.equal(s.rules[0].bookings, 3)
  assert.equal(s.open_points, 3)
  assert.match(todo(s, "d").find((t) => /Approve/.test(t.text)).text, /clears 3 open point/)
})

test("approve, filed and dashboard work end to end on the command line", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "fm-"))
  const dir = path.join(root, "voorbeeld")
  fm("init", dir, "--name", "Voorbeeld B.V.", "--start", "2026-07-01")
  fs.writeFileSync(path.join(dir, "rules.csv"), "match,direction,btw_type,vat_rate,bank,category,status,note\nCloudco,expense,import,,match,,proposed,US hosting\n")
  fs.writeFileSync(path.join(dir, "inbox", "b.csv"), "date,direction,counterparty,description,invoice_number,total,vat,vat_rate,btw_type,document,due_date\n2026-08-01,expense,Cloudco Inc,Hosting,1,\"10,00\",0,,,documents/x.pdf,\n")
  fm("run", dir, "--today", "2026-10-06")

  assert.throws(() => fm("approve", dir, "Nobody"), /no rule with match "Nobody"/)
  assert.deepEqual(JSON.parse(fm("approve", dir, "cloudco")), { approved: ["cloudco"], bookings_changed: 1 })
  assert.match(fs.readFileSync(path.join(dir, "rules.csv"), "utf8"), /Cloudco,expense,import,,match,,approved,US hosting/)

  assert.throws(() => fm("filed", dir, "2026-Q3"), /--date YYYY-MM-DD is required/)
  fm("filed", dir, "2026-Q3", "--date", "2026-10-06")
  assert.equal(JSON.parse(fs.readFileSync(path.join(dir, "entity.json"), "utf8")).filed["2026-Q3"], "2026-10-06")

  const out = path.join(root, "books.html")
  fm("dashboard", dir, path.join(root, "not-set-up"), "--out", out, "--today", "2026-10-06")
  const html = fs.readFileSync(out, "utf8")
  assert.match(html, /Voorbeeld B\.V\./)
  assert.match(html, /2026-Q4/) // Q3 is filed, so the running quarter is next
  assert.match(html, /not set up/)
})

test("the page escapes names from bank data", () => {
  const e = entity({ config: { name: "<script>x</script>" } })
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "fm-"))
  return import("../src/dashboard.js").then(({ renderDashboard }) => {
    const html = renderDashboard([{ dir: root, label: "x", e }], "2026-10-06")
    assert.ok(!html.includes("<script>x"))
  })
})

test("never 'ready to file' while the quarter runs or the bank data stops early: that would invite a wrong filing", () => {
  const booked = [{ id: "s", date: "2026-08-01", direction: "income", counterparty: "K", currency: "EUR", total_cents: 1210, vat_cents: 210, base_cents: 1000, btw_type: "binnenland", vat_rate: 21, status: "approved", documents: ["d"] }]
  const e = entity({ config: { start: "2026-07-01" }, bookings: booked, bank: [{ date: "2026-09-15", amount_cents: 1210, counterparty: "K", match_status: "matched" }] })
  assert.equal(entityStatus(e, "2026-09-20").ready, false) // quarter still running
  assert.equal(entityStatus(e, "2026-10-06").ready, false) // bank stops on 15 Sep
  e.bank.push({ date: "2026-09-30", amount_cents: -5, counterparty: "Bank", match_status: "ignored" })
  const s = entityStatus(e, "2026-10-06")
  assert.equal(s.ready, true)
  assert.ok(todo(s, "d").some((t) => /is ready\. File it/.test(t.text)))
})

test("the daily deadline message says when bank data stops early, and then never says 'ready to file'", async () => {
  const { watch } = await import("../src/watch.js")
  const booked = [{ id: "s", date: "2026-08-01", direction: "income", counterparty: "K", currency: "EUR", total_cents: 1210, vat_cents: 210, base_cents: 1000, btw_type: "binnenland", vat_rate: 21, status: "approved", documents: ["d"] }]
  const msgs = watch({ config: { name: "V", start: "2026-07-01" }, bank: [{ date: "2026-08-02", amount_cents: 1210, counterparty: "K", match_status: "matched" }], bookings: booked }, "2026-10-20")
  const m = msgs.find((x) => /2026-Q3/.test(x.text)).text
  assert.match(m, /bank data stops on 2026-08-02/)
  assert.doesNotMatch(m, /ready to file/)
})
