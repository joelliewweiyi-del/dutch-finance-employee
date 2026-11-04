// The quickstart in examples/quickstart/README.md, run as written. The figures there are what a
// stranger checks first; if the engine changes them, this fails before the README lies.
import { test } from "node:test"
import assert from "node:assert/strict"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { spawnSync } from "node:child_process"

const fm = (...a) => {
  const r = spawnSync(process.execPath, [path.resolve("bin/fm.js"), ...a], { encoding: "utf8" })
  if (r.status !== 0) throw new Error(r.stderr || r.stdout)
  return r.stdout
}
const form = (report) => Object.fromEntries([...report.matchAll(/^\| (\d[a-e]) \| ([\d.]*) \| \**([\d.]*)\** \|$/gm)].map((m) => [m[1], [m[2], m[3]]]))

test("quickstart part 1: one open point until the printer's rule is approved, then the return in the README", () => {
  const dir = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "fm-qs-")), "studio")
  fs.cpSync("examples/quickstart/studio", dir, { recursive: true })
  fm("run", dir, "--today", "2026-10-15")
  const draft = fm("report", dir, "--quarter", "2026-Q3", "--today", "2026-10-15")
  assert.match(draft, /\*\*DRAFT\.\*\* 1 open point left/)
  assert.match(draft, /- 2026-09-08 Drukkerij Voorbeeld 5521: BTW type binnenland is proposed, not approved/)
  fm("approve", dir, "Drukkerij")
  const ready = fm("report", dir, "--quarter", "2026-Q3", "--today", "2026-10-15")
  assert.match(ready, /\*\*Ready to file\.\*\*/)
  assert.deepEqual(form(ready), {
    "1a": ["4.000", "840"],
    "3b": ["2.500", ""],
    "4a": ["60", "12"],
    "4b": ["150", "31"],
    "5a": ["", "883"],
    "5b": ["", "307"],
    "5c": ["", "576"],
  })
  // The card payment without a receipt is listed, and does not block.
  assert.match(ready, /\| 2026-07-25 \| Lunchcafe De Voorbeeld \| -18,50 \|/)
})

test("quickstart part 2 before review: the model's readings wait, and the return says so", () => {
  // The state after the first agent run, without calling a model: the readings sit in inbox/review.
  const dir = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "fm-qs2-")), "studio")
  fs.cpSync("examples/quickstart/studio", dir, { recursive: true })
  const typed = fs.readFileSync(path.join(dir, "inbox", "invoices.csv"), "utf8")
  fs.rmSync(path.join(dir, "inbox", "invoices.csv"))
  fs.mkdirSync(path.join(dir, "inbox", "review"))
  fs.writeFileSync(path.join(dir, "inbox", "review", "model-read-2026-10-15.csv"), typed)
  fm("run", dir, "--today", "2026-10-15")
  assert.match(fs.readFileSync(path.join(dir, "reports", "btw-2026-Q3.md"), "utf8"), /\*\*DRAFT\.\*\* 10 open points left/)
})
