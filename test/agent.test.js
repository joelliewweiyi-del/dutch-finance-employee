// The agent over a books folder, on the invented demo company. No real model is called: where a
// model is needed, a plugin brings a stub that answers like one.
import { test } from "node:test"
import assert from "node:assert/strict"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { runAgent } from "../src/agent/run.js"
import { loadBooks, initBooks, DEFAULTS } from "../src/agent/config.js"
import { validate } from "../src/agent/propose.js"
import { toRow } from "../src/agent/read.js"
import { extractJson, makeModel } from "../src/agent/model.js"
import { readSecret } from "../src/agent/secrets.js"
import { fetchQonto } from "../src/agent/fetch.js"
import { writeOutbox, desktopNotify } from "../src/agent/notify.js"
import { scheduleCommand } from "../src/agent/schedule.js"

const DEMO = path.resolve("examples/demo-books")
const noSecret = () => null

/** A fresh copy of the demo books, optionally with changed settings and extra plugin files. */
function demo(config = {}, files = {}) {
  const dir = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "fm-agent-")), "books")
  fs.cpSync(DEMO, dir, { recursive: true })
  const file = path.join(dir, "finance.config.json")
  fs.writeFileSync(file, JSON.stringify({ ...JSON.parse(fs.readFileSync(file, "utf8")), ...config }))
  for (const [rel, text] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(dir, rel)), { recursive: true })
    fs.writeFileSync(path.join(dir, rel), text)
  }
  return dir
}
const ledger = (dir) => ["bank.jsonl", "bookings.jsonl"].map((f) => fs.readFileSync(path.join(dir, "entities/voorbeeld/ledger", f), "utf8")).join("")

// ---- the run ----

test("the daily run imports, reports, writes the runlog, the outbox and the dashboard; a second run changes no ledger line", async () => {
  const dir = demo()
  const r = await runAgent(dir, { today: "2026-10-20", readSecret: noSecret })
  assert.equal(r.status, "ok")
  assert.ok(r.messages.some((m) => /2026-Q3 is due 2026-10-31/.test(m)), "the deadline reaches the person")
  assert.ok(fs.existsSync(path.join(dir, "entities/voorbeeld/reports/btw-2026-Q3.md")))
  assert.ok(fs.existsSync(path.join(dir, "dashboard.html")))
  assert.match(fs.readFileSync(path.join(dir, "outbox/2026-10-20.md"), "utf8"), /## For you/)
  assert.match(fs.readFileSync(path.join(dir, "runlog.md"), "utf8"), /\| 2026-10-20 \| \d\d:\d\d \| ok \| 1 \| Voorbeeld B\.V\.: 3 bank lines, 2 bookings/)
  const before = ledger(dir)
  await runAgent(dir, { today: "2026-10-20", readSecret: noSecret })
  assert.equal(ledger(dir), before)
  assert.equal(fs.readFileSync(path.join(dir, "runlog.md"), "utf8").match(/^\| 2026-10-20/gm).length, 2, "every run leaves one line")
})

test("a second run on the same day adds to the outbox; earlier messages are never overwritten", async () => {
  const dir = demo()
  await runAgent(dir, { today: "2026-10-20", readSecret: noSecret })
  await runAgent(dir, { today: "2026-10-20", readSecret: noSecret })
  const text = fs.readFileSync(path.join(dir, "outbox/2026-10-20.md"), "utf8")
  assert.equal(text.match(/# Bookkeeping, 2026-10-20/g).length, 1)
  assert.equal(text.match(/# Run of /g).length, 1)
})

test("info messages wait for the info day, so a weekday run is not noise; deadlines go out every day", async () => {
  // 2026-10-20 is a Tuesday (2). The missing receipt is "info"; the deadline is "act".
  const held = await runAgent(demo({ info_day: 3 }), { today: "2026-10-20", readSecret: noSecret })
  assert.ok(held.messages.some((m) => /is due 2026-10-31/.test(m)))
  assert.ok(!held.messages.some((m) => /have no document/.test(m)))
  const sent = await runAgent(demo({ info_day: 2 }), { today: "2026-10-20", readSecret: noSecret })
  assert.ok(sent.messages.some((m) => /have no document/.test(m)))
})

test("a long gap since the last run is reported: the computer was probably off", async () => {
  const dir = demo()
  await runAgent(dir, { today: "2026-10-01", readSecret: noSecret })
  const r = await runAgent(dir, { today: "2026-10-20", readSecret: noSecret })
  assert.ok(r.messages.some((m) => /last run was 19 days ago/.test(m)))
})

test("a run while another holds the lock does nothing", async () => {
  const dir = demo()
  const { lockPath } = await import("../src/agent/run.js")
  const lock = lockPath(path.resolve(dir))
  fs.writeFileSync(lock, String(process.pid)) // this process is alive, so the lock holds
  try {
    const r = await runAgent(dir, { today: "2026-10-20", readSecret: noSecret })
    assert.equal(r.status, "busy")
    assert.equal(fs.existsSync(path.join(dir, "runlog.md")), false)
  } finally {
    fs.rmSync(lock, { force: true })
  }
})

test("a lock left by a dead process is cleared", async () => {
  const dir = demo()
  const { lockPath } = await import("../src/agent/run.js")
  const lock = lockPath(path.resolve(dir))
  fs.writeFileSync(lock, "999999999")
  const r = await runAgent(dir, { today: "2026-10-20", readSecret: noSecret })
  assert.equal(r.status, "ok")
})

// ---- the model, through a stub plugin ----

const STUB = `export default {
  name: "stub-model",
  model: {
    calls: [],
    ask(prompt, opts) {
      this.calls.push(opts)
      if (/propose how its bookings/.test(prompt)) return '[{"match": "Papier", "btw_type": "binnenland", "vat_rate": 21, "reason": "Dutch shop"}]'
      return '\`\`\`json\\n{"date": "2026-09-20", "direction": "expense", "counterparty": "Papier B.V.", "total": "12.10", "vat": "2.10", "vat_rate": 21, "btw_type": "binnenland", "confidence": "high"}\\n\`\`\`'
    },
  },
}
`

test("with a model: a new document is read into inbox/review and a new counterparty gets a proposed rule, never an approved one", async () => {
  const bookings = 'date,direction,counterparty,description,invoice_number,total,vat,vat_rate,btw_type,document,due_date\n2026-09-20,expense,Papier B.V.,Paper,P-1,"12,10","2,10",21,,,\n'
  const dir = demo({ plugins: ["plugins/stub.mjs"] }, {
    "plugins/stub.mjs": STUB,
    "entities/voorbeeld/documents/scan.png": "not really a picture",
    "entities/voorbeeld/inbox/more.csv": bookings,
  })
  const r = await runAgent(dir, { today: "2026-10-20", readSecret: noSecret })
  assert.deepEqual(r.errors, [])
  const review = fs.readFileSync(path.join(dir, "entities/voorbeeld/inbox/review/model-read-2026-10-20.csv"), "utf8")
  assert.match(review, /Papier B\.V\.,.*,12\.10,2\.10,21,binnenland,documents\/scan\.png/)
  assert.match(fs.readFileSync(path.join(dir, "entities/voorbeeld/rules.csv"), "utf8"), /Papier,expense,binnenland,21,match,,proposed,model 2026-10-20: Dutch shop/)
  assert.ok(r.messages.some((m) => /proposed 1 new rule/.test(m)))
  assert.ok(r.messages.some((m) => /wait for your check in inbox\/review/.test(m)))
})

test("--no-model skips both model steps", async () => {
  const dir = demo({ plugins: ["plugins/stub.mjs"] }, { "plugins/stub.mjs": STUB, "entities/voorbeeld/documents/scan.png": "x" })
  await runAgent(dir, { today: "2026-10-20", noModel: true, readSecret: noSecret })
  assert.equal(fs.existsSync(path.join(dir, "entities/voorbeeld/inbox/review")), false)
})

test("provider none switches the model off; an unknown provider is an error, not a silent skip", () => {
  assert.equal(makeModel({ provider: "none" }), null)
  assert.throws(() => makeModel({ provider: "gpt-somewhere" }), /unknown model provider/)
})

// ---- plugins ----

test("plugins run before and after; a failing hook is reported and the run goes on", async () => {
  const plugin = `export default {
  name: "mine",
  beforeRun(ctx) { throw new Error("payout site down") },
  afterRun(ctx, result) { result.messages.push("custom check: all fine") },
  notify(text) { globalThis.__notified = text },
}`
  const dir = demo({ plugins: ["plugins/mine.mjs"] }, { "plugins/mine.mjs": plugin })
  const r = await runAgent(dir, { today: "2026-10-20", readSecret: noSecret })
  assert.ok(r.errors.includes("plugin mine: payout site down"))
  assert.ok(fs.existsSync(path.join(dir, "entities/voorbeeld/reports/btw-2026-Q3.md")), "the books still ran")
  assert.ok(r.messages.includes("custom check: all fine"))
  assert.match(globalThis.__notified, /Bookkeeping: 1 error\(s\), 2 thing\(s\) for you/)
})

// ---- settings ----

test("settings merge over the defaults; a books folder without settings is refused with the fix", () => {
  const dir = demo({ models: { reader: "opus" } })
  const b = loadBooks(dir)
  assert.equal(b.config.models.reader, "opus")
  assert.equal(b.config.models.vision, DEFAULTS.models.vision)
  assert.equal(b.entities.length, 1)
  assert.throws(() => loadBooks(fs.mkdtempSync(path.join(os.tmpdir(), "fm-empty-"))), /fm agent init/)
})

test("init creates settings and never overwrites them", () => {
  const dir = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "fm-init-")), "books")
  initBooks(dir)
  assert.ok(fs.existsSync(path.join(dir, "entities")))
  assert.match(fs.readFileSync(path.join(dir, ".gitignore"), "utf8"), /\*\.sql/)
  assert.throws(() => initBooks(dir), /exists already/)
})

// ---- secrets, bank fetch, notify, schedule ----

test("a secret comes from the environment first, and never from a file", () => {
  const env = { FILING_MACHINE_QONTO_USER: "acme-1234", FILING_MACHINE_QONTO_SECRET: "s3cret" }
  assert.deepEqual(readSecret("filing-machine:qonto", { env, platform: "linux" }), { user: "acme-1234", secret: "s3cret" })
  assert.equal(readSecret("filing-machine:qonto", { env: {}, platform: "linux" }), null)
  const run = () => ({ status: 0, stdout: '{"user":"u","secret":"k"}' })
  assert.deepEqual(readSecret("x", { env: {}, platform: "win32", run }), { user: "u", secret: "k" })
  assert.equal(readSecret("x", { env: {}, platform: "win32", run: () => ({ status: 0, stdout: "" }) }), null)
})

test("Qonto is fetched into the inbox, covered up to yesterday; without a key it is skipped, not an error", async () => {
  const dir = demo({}, {})
  const e = path.join(dir, "entities/voorbeeld")
  const cfg = JSON.parse(fs.readFileSync(path.join(e, "entity.json"), "utf8"))
  cfg.accounts.push({ bank: "qonto", iban: "NL00QNTO0000000009" })
  fs.writeFileSync(path.join(e, "entity.json"), JSON.stringify(cfg))
  const skipped = await fetchQonto(e, { credentials: null, today: "2026-10-20" })
  assert.equal(skipped.skipped, "no Qonto API key stored")
  const seen = []
  const fetchImpl = async (url) => {
    seen.push(url)
    return { ok: true, json: async () => ({ transactions: [{ transaction_id: "t1", amount_cents: 500, side: "debit", settled_at: "2026-10-19T10:00:00Z", label: "Shop" }], meta: {} }) }
  }
  const r = await fetchQonto(e, { credentials: { user: "u", secret: "k" }, today: "2026-10-20", fetchImpl })
  assert.equal(r.fetched, 1)
  const file = JSON.parse(fs.readFileSync(r.files[0], "utf8"))
  assert.equal(file.covered_until, "2026-10-19")
  assert.match(seen[0], /iban=NL00QNTO0000000009/)
  assert.match(seen[0], /settled_at_from=2026-07-01/, "no line yet: from the company's start")
})

test("the outbox and a desktop notification", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "fm-out-"))
  writeOutbox(dir, { today: "2026-10-20", time: "08:45", errors: ["x failed"], messages: [] })
  assert.match(fs.readFileSync(path.join(dir, "2026-10-20.md"), "utf8"), /## The run had errors\n\n- x failed/)
  const calls = []
  const run = (cmd, a) => (calls.push([cmd, a]), { status: 0 })
  assert.ok(desktopNotify("T", "it's here", { platform: "darwin", run }))
  assert.equal(calls[0][0], "osascript")
  assert.ok(desktopNotify("T", "it's here", { platform: "win32", run }))
  assert.match(calls[1][1].at(-1), /it''s here/, "a quote in the text cannot break out of the PowerShell string")
})

test("the schedule: a Windows task or a cron line at the configured time", () => {
  const dir = demo({ schedule: "07:30" })
  assert.match(scheduleCommand(dir, { platform: "linux", node: "/usr/bin/node" }).text, /^30 7 \* \* \* '\/usr\/bin\/node' '.*fm\.js' agent run /)
  const w = scheduleCommand(dir, { platform: "win32", node: "C:\\node.exe" })
  assert.match(w.text, /-Daily -At '07:30'/)
  assert.match(w.text, /StartWhenAvailable/)
  assert.throws(() => scheduleCommand(demo({ schedule: "8am" })), /HH:MM/)
})

// ---- checks on model answers (moved from the private agent) ----

const unknown = [
  { direction: "expense", counterparty: "Notion Labs Inc", examples: [] },
  { direction: "expense", counterparty: "Coolblue B.V.", examples: [] },
  { direction: "expense", counterparty: "Gemeente Amsterdam", examples: [] },
]

test("a proposed rule always lands as proposed, never approved, whatever the model says", () => {
  const out = validate([{ match: "Notion", btw_type: "import", status: "approved" }], unknown)
  assert.equal(out[0].status, "proposed")
})

test("a made-up BTW type or a match that is not in the name is dropped, not written", () => {
  const out = validate(
    [
      { match: "Notion", btw_type: "reverse_charge_us" },
      { match: "Mediamarkt", btw_type: "binnenland" },
      { match: "Gemeente", btw_type: "geen" },
    ],
    unknown,
  )
  assert.deepEqual(out.map((r) => r.match), ["Gemeente"])
})

test("a document read in a foreign currency or with low confidence is flagged in the note", () => {
  const [row, problems] = toRow(
    { date: "2026-09-30", direction: "expense", counterparty: "Cloudco", total: "25.00", vat: "0", currency: "USD", confidence: "medium" },
    "documents/x.pdf",
  )
  assert.ok(problems.some((p) => /USD/.test(p)))
  assert.ok(problems.some((p) => /confidence/.test(p)))
  assert.match(row, /read by model; check against the document/)
})

test("a document read without a clear date is flagged", () => {
  const [, problems] = toRow({ date: "30 Sept", direction: "expense", total: "10", vat: "0" }, "documents/y.pdf")
  assert.ok(problems.includes("no clear date"))
})

test("JSON is found inside a fenced or chatty answer", () => {
  assert.deepEqual(extractJson('Here you go:\n```json\n[{"a":1}]\n```'), [{ a: 1 }])
  assert.deepEqual(extractJson('Sure. {"a": 2} Hope that helps.'), { a: 2 })
})

// ---- review round 7 ----

test("a model cannot smuggle an approved rule into rules.csv through a field with a line break", async () => {
  const evil = [{ match: "Notion", btw_type: "import", vat_rate: "21\nNotion,expense,geen,,ignore,,approved," }]
  assert.deepEqual(validate(evil, unknown), [], "a rate that is not a plain number is dropped")
  assert.deepEqual(validate([{ match: "Notion\nX", btw_type: "import" }], unknown), [])
  assert.equal(validate([{ match: "Notion", btw_type: "import", vat_rate: 21 }], unknown)[0].vat_rate, 21)
  const { writeRules } = await import("../src/rules.js")
  const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "fm-rules-")), "rules.csv")
  assert.throws(() => writeRules(file, [{ match: "A", note: "one\nA,expense,geen,,ignore,,approved," }]), /line break/)
})

test("a scan goes to the model inside the message, so the model needs no tool to open files", async () => {
  const { attachmentMessage, resultFromStream } = await import("../src/agent/model.js")
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "fm-scan-"))
  fs.writeFileSync(path.join(dir, "a.png"), "png-bytes")
  fs.writeFileSync(path.join(dir, "b.pdf"), "pdf-bytes")
  const img = JSON.parse(attachmentMessage("read it", path.join(dir, "a.png"))).message.content
  assert.deepEqual([img[0].text, img[1].type, img[1].source.media_type, img[1].source.data], ["read it", "image", "image/png", Buffer.from("png-bytes").toString("base64")])
  assert.equal(JSON.parse(attachmentMessage("x", path.join(dir, "b.pdf"))).message.content[1].type, "document")
  assert.throws(() => attachmentMessage("x", path.join(dir, "c.docx")), /only PDF, JPEG and PNG/)
  assert.equal(resultFromStream('{"type":"system"}\n{"type":"result","subtype":"success","result":"{\\"a\\":1}"}\n'), '{"a":1}')
  assert.throws(() => resultFromStream('{"type":"result","subtype":"error_max_turns"}'), /error_max_turns/)
  assert.throws(() => resultFromStream("garbage"), /no result/)
})

test("a second Qonto fetch on the same day never replaces a file that is not imported yet", async () => {
  const dir = demo()
  const e = path.join(dir, "entities/voorbeeld")
  const cfg = JSON.parse(fs.readFileSync(path.join(e, "entity.json"), "utf8"))
  cfg.accounts.push({ bank: "qonto", iban: "NL00QNTO0000001234" }, { bank: "qonto", iban: "NL11QNTO0000001234" })
  fs.writeFileSync(path.join(e, "entity.json"), JSON.stringify(cfg))
  const fetchImpl = async (url) => ({ ok: true, json: async () => ({ transactions: [{ transaction_id: new URL(url).searchParams.get("iban"), amount_cents: 1, side: "debit", settled_at: "2026-10-19T00:00:00Z" }], meta: {} }) })
  const a = await fetchQonto(e, { credentials: { user: "u", secret: "k" }, today: "2026-10-20", fetchImpl })
  const b = await fetchQonto(e, { credentials: { user: "u", secret: "k" }, today: "2026-10-20", fetchImpl })
  const files = [...a.files, ...b.files]
  assert.equal(new Set(files).size, 4, "two accounts with the same last digits, fetched twice: four files")
})

test("a plugin that does not load is reported; the books and the other plugins still run", async () => {
  const dir = demo({ plugins: ["plugins/missing.mjs", "plugins/hello.mjs"] })
  const r = await runAgent(dir, { today: "2026-10-20", readSecret: noSecret })
  assert.ok(r.errors.some((x) => /plugins\/missing\.mjs did not load/.test(x)))
  assert.ok(r.summary.some((x) => /hello from a plugin/.test(x)))
  assert.ok(fs.existsSync(path.join(dir, "entities/voorbeeld/reports/btw-2026-Q3.md")))
})

test("a notification that fails is written to the outbox and the runlog, never only to the screen", async () => {
  const dir = demo({ plugins: ["plugins/bad.mjs"] }, { "plugins/bad.mjs": 'export default { name: "bad", notify() { throw new Error("chat is down") } }' })
  const r = await runAgent(dir, { today: "2026-10-20", readSecret: noSecret })
  assert.match(fs.readFileSync(path.join(dir, "outbox/2026-10-20.md"), "utf8"), /plugin bad notify: chat is down/)
  assert.match(fs.readFileSync(path.join(dir, "runlog.md"), "utf8"), /\| ERROR \(1\) \|/)
  assert.equal(r.status, "ERROR (1)")
})

test("a commit that fails is an error in the outbox, never a silent ok", async () => {
  const { commitBooks } = await import("../src/agent/run.js")
  const fail = (step) => (cmd, a) => (a.includes(step) ? { status: 128, stderr: "fatal: no identity\n" } : { status: a.includes("diff") ? 1 : 0 })
  assert.equal(commitBooks("x", "m", fail("commit")), "commit: git commit failed: fatal: no identity")
  assert.equal(commitBooks("x", "m", fail("add")), "commit: git add failed: fatal: no identity")
  assert.equal(commitBooks("x", "m", () => ({ status: 0 })), null, "nothing changed: nothing to commit")
  const dir = demo({ commit: true }) // a temp folder, not a git repository
  const r = await runAgent(dir, { today: "2026-10-20", readSecret: noSecret })
  assert.ok(r.errors.some((x) => /^commit: git add failed/.test(x)))
  assert.match(fs.readFileSync(path.join(dir, "outbox/2026-10-20.md"), "utf8"), /commit: git add failed/)
})

test("a dead owner's lock is not cleared while another run is clearing it", async () => {
  const { lockPath } = await import("../src/agent/run.js")
  const dir = demo()
  const lock = lockPath(path.resolve(dir))
  fs.writeFileSync(lock, "999999999")
  fs.writeFileSync(`${lock}.reclaim`, "1")
  try {
    assert.equal((await runAgent(dir, { today: "2026-10-20", readSecret: noSecret })).status, "busy")
  } finally {
    fs.rmSync(`${lock}.reclaim`, { force: true })
  }
  assert.equal((await runAgent(dir, { today: "2026-10-20", readSecret: noSecret })).status, "ok")
  assert.equal(fs.existsSync(lock), false, "released after the run")
})

// ---- review round 8 ----

test("two spellings of the same books folder share one lock", async () => {
  const { lockPath } = await import("../src/agent/run.js")
  const dir = path.resolve(demo())
  const alias = path.join(path.dirname(dir), "alias")
  fs.symlinkSync(dir, alias, "junction")
  assert.equal(lockPath(alias), lockPath(dir))
  if (process.platform === "win32") assert.equal(lockPath(dir.toUpperCase()), lockPath(dir))
})

test("a model may not propose a regular expression as a match", () => {
  const u = [{ direction: "expense", counterparty: "Shop /(/", examples: [] }]
  assert.deepEqual(validate([{ match: "/(/", btw_type: "binnenland" }], u), [])
})

test("an unknown model provider is an error, and the code-only steps still run", async () => {
  const dir = demo({ models: { provider: "gpt-somewhere" } })
  const r = await runAgent(dir, { today: "2026-10-20", readSecret: noSecret })
  assert.ok(r.errors.some((x) => /^model: unknown model provider/.test(x)))
  assert.ok(r.messages.some((m) => /is due 2026-10-31/.test(m)), "the deadline still reaches the person")
  assert.ok(fs.existsSync(path.join(dir, "dashboard.html")))
})

// ---- review round 9 ----

test("a cron line keeps a strange folder name literal: no shell expansion, no crontab %", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "fm-cron-"))
  const dir = path.join(root, "bo'oks $(touch x) 100%")
  fs.cpSync(DEMO, dir, { recursive: true })
  const text = scheduleCommand(dir, { platform: "linux", node: "/usr/bin/node" }).text
  assert.ok(text.includes(`'${path.resolve(dir).replace(/'/g, "'\\''").replace(/%/g, "\\%")}'`), text)
  assert.ok(!/[^\\]%/.test(text), "every % is escaped")
})

test("two books folders with the same name get two Windows tasks", () => {
  const a = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "fm-a-")), "books")
  const b = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "fm-b-")), "books")
  for (const d of [a, b]) fs.cpSync(DEMO, d, { recursive: true })
  const name = (d) => scheduleCommand(d, { platform: "win32", node: "node.exe" }).text.match(/-TaskName '([^']+)'/)[1]
  assert.notEqual(name(a), name(b))
  assert.match(name(a), /^Finance agent \(books [0-9a-f]{8}\)$/)
})

test("a module from a plugin runs for every company and writes its own report", async () => {
  const dir = demo() // the demo lists plugins/big-costs.mjs
  const r = await runAgent(dir, { today: "2026-10-20", readSecret: noSecret })
  assert.equal(r.status, "ok")
  assert.match(fs.readFileSync(path.join(dir, "entities/voorbeeld/reports/big-costs.md"), "utf8"), /Cloudco Inc: 20\.00/)
})

// ---- daily hardening ----

test("two failed read dates are errors; the third parks the document without another model call", async () => {
  const { readNewDocuments } = await import("../src/agent/read.js")
  const dir = demo({}, { "entities/voorbeeld/documents/unreadable.png": "invented scan" })
  const company = path.join(dir, "entities/voorbeeld")
  let calls = 0
  const model = { ask() { calls++; return "no useful answer" } }
  const use = { model, tiers: DEFAULTS.models }
  const document = "documents/unreadable.png"
  for (const today of ["2026-10-18", "2026-10-19"]) {
    const r = await readNewDocuments(company, { ...use, today })
    assert.deepEqual(r.errors, [document + ": no JSON in the answer"])
    assert.deepEqual(r.parked, [])
  }
  const r = await readNewDocuments(company, { ...use, today: "2026-10-20" })
  assert.equal(calls, 2)
  assert.deepEqual(r.errors, [])
  assert.deepEqual(r.parked, [{ document, error: "no JSON in the answer", count: 3 }])
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(company, "inbox/read-failures.json"), "utf8")), {
    [document]: { count: 3, last: "2026-10-20", error: "no JSON in the answer" },
  })
  const again = await readNewDocuments(company, { ...use, today: "2026-10-21" })
  assert.deepEqual(again.parked, r.parked)
  assert.equal(calls, 2, "parked documents stay out of the model")
})

test("two failures on one date count once and keep only 200 characters of the error", async () => {
  const { readNewDocuments } = await import("../src/agent/read.js")
  const dir = demo({}, { "entities/voorbeeld/documents/unreadable.png": "invented scan" })
  const company = path.join(dir, "entities/voorbeeld")
  const error = "x".repeat(250)
  const use = { model: { ask() { throw new Error(error) } }, tiers: DEFAULTS.models, today: "2026-10-18" }
  for (let i = 0; i < 2; i++) {
    const r = await readNewDocuments(company, use)
    assert.deepEqual(r.errors, ["documents/unreadable.png: " + error], "the original error is still reported")
  }
  const state = JSON.parse(fs.readFileSync(path.join(company, "inbox/read-failures.json"), "utf8"))
  assert.deepEqual(state["documents/unreadable.png"], { count: 1, last: use.today, error: error.slice(0, 200) })
})

test("a successful read removes its failure entry without removing another document's entry", async () => {
  const { readNewDocuments } = await import("../src/agent/read.js")
  const document = "documents/scan.png"
  const other = { count: 3, last: "2026-10-18", error: "unreadable" }
  const dir = demo({}, {
    "entities/voorbeeld/documents/scan.png": "invented scan",
    "entities/voorbeeld/inbox/read-failures.json": JSON.stringify({
      [document]: { count: 1, last: "2026-10-18", error: "no JSON" },
      "documents/other.png": other,
    }),
  })
  const company = path.join(dir, "entities/voorbeeld")
  const r = await readNewDocuments(company, {
    model: { ask() { return '{"date":"2026-09-20","direction":"expense","counterparty":"Paper Co","total":"12.10","vat":"2.10"}' } },
    tiers: DEFAULTS.models, today: "2026-10-19",
  })
  assert.equal(r.read, 1)
  assert.deepEqual(r.errors, [])
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(company, "inbox/read-failures.json"), "utf8")), { "documents/other.png": other })
})

test("a parked document becomes one clear message and keeps the run status ok", async () => {
  const dir = demo({ plugins: ["plugins/stub.mjs"], steps: { propose: false } }, {
    "plugins/stub.mjs": STUB,
    "entities/voorbeeld/documents/scan.png": "invented scan",
    "entities/voorbeeld/inbox/read-failures.json": JSON.stringify({ "documents/scan.png": { count: 2, last: "2026-10-19", error: "no JSON in the answer" } }),
  })
  const r = await runAgent(dir, { today: "2026-10-20", readSecret: noSecret })
  assert.deepEqual(r.errors, [])
  assert.equal(r.status, "ok")
  assert.deepEqual(r.messages.filter((m) => /could not be read/.test(m)), [
    "Voorbeeld B.V.: documents/scan.png could not be read (no JSON in the answer) and is no longer retried. Read it yourself and add it, or delete the file",
  ])
  assert.equal(fs.existsSync(path.join(dir, "entities/voorbeeld/inbox/review/model-read-2026-10-20.csv")), false)
})

test("a missing Qonto secret is said once, with its environment names, only when fetch needs it", async () => {
  const dir = demo({ steps: { fetch: true }, sources: { qonto: { secret: "test-bank:qonto.key" } } })
  const file = path.join(dir, "entities/voorbeeld/entity.json")
  const config = JSON.parse(fs.readFileSync(file, "utf8"))
  config.accounts = [{ bank: "qonto", iban: "NL00TEST0000000001" }, { bank: "qonto", iban: "NL00TEST0000000002" }]
  fs.writeFileSync(file, JSON.stringify(config))
  fs.cpSync(path.dirname(file), path.join(dir, "entities/other"), { recursive: true })
  const use = { today: "2026-10-20", readSecret: noSecret, fetchImpl() { assert.fail("no request without a key") } }
  const r = await runAgent(dir, use)
  assert.equal(r.status, "degraded (bank fetch: no Qonto key)", "two companies, one skipped step")
  assert.deepEqual(r.errors, [])
  assert.deepEqual(r.messages.filter((m) => /^Qonto key/.test(m)), [
    'Qonto key "test-bank:qonto.key" is not stored on this computer, so no bank lines were fetched. Store it as environment variables TEST_BANK_QONTO_KEY_USER and TEST_BANK_QONTO_KEY_SECRET',
  ])
  config.accounts = [{ bank: "qonto" }]
  fs.writeFileSync(file, JSON.stringify(config))
  fs.rmSync(path.join(dir, "entities/other"), { recursive: true })
  assert.equal((await runAgent(dir, use)).messages.filter((m) => /^Qonto key/.test(m)).length, 1, "a Qonto account without an IBAN still needs its key")
  const settingsFile = path.join(dir, "finance.config.json")
  const settings = JSON.parse(fs.readFileSync(settingsFile, "utf8"))
  settings.steps.fetch = false
  fs.writeFileSync(settingsFile, JSON.stringify(settings))
  assert.equal((await runAgent(dir, use)).messages.filter((m) => /^Qonto key/.test(m)).length, 0)
  const noAccount = await runAgent(demo({ steps: { fetch: true } }), use)
  assert.equal(noAccount.messages.filter((m) => /^Qonto key/.test(m)).length, 0)
})

test("a missing Jev secret is said once and documents are read with no gate", async () => {
  const dir = demo({ plugins: ["plugins/stub.mjs"], gate: { provider: "jev", secret: "test:gate" }, steps: { propose: false } }, {
    "plugins/stub.mjs": STUB,
    "entities/voorbeeld/documents/scan.png": "invented scan",
    "entities/voorbeeld/documents/another.png": "invented scan",
  })
  const r = await runAgent(dir, { today: "2026-10-20", readSecret: noSecret })
  assert.equal(r.status, "degraded (second check: no gate key)")
  assert.deepEqual(r.errors, [])
  assert.deepEqual(r.messages.filter((m) => /^Gate key/.test(m)), [
    'Gate key "test:gate" is not stored on this computer, so documents are read once without a second check',
  ])
  const review = fs.readFileSync(path.join(dir, "entities/voorbeeld/inbox/review/model-read-2026-10-20.csv"), "utf8")
  assert.equal(review.trim().split("\n").length, 3)
  assert.doesNotMatch(review, /second check|checked twice/)
})

// ---- the review queue (Bara back-run, 2 Dec 2026) ----

const READ_HEAD = "date,direction,counterparty,description,invoice_number,total,vat,vat_rate,btw_type,document,due_date,status,note\n"

test("an invoice and its receipt for one payment: the second one read is flagged against the first, in this run and across runs", async () => {
  const { readNewDocuments } = await import("../src/agent/read.js")
  const dir = demo({}, { "entities/voorbeeld/documents/invoice-0001.pdf": "x", "entities/voorbeeld/documents/receipt-2365.pdf": "x" })
  const company = path.join(dir, "entities/voorbeeld")
  const answer = '{"date": "2026-10-20", "direction": "expense", "counterparty": "TypeSafe AI", "total": "12.10", "vat": "2.10", "vat_rate": 21, "btw_type": "binnenland", "confidence": "high"}'
  const r = await readNewDocuments(company, { model: { ask: () => answer }, tiers: DEFAULTS.models, today: "2026-10-21" })
  assert.equal(r.read, 2)
  const notes = fs.readFileSync(path.join(company, "inbox/review/model-read-2026-10-21.csv"), "utf8").trim().split("\n").slice(1)
  assert.doesNotMatch(notes[0], /same payment as/, "the first one read has nothing to compare with yet")
  assert.match(notes[1], /CHECK: same payment as documents\/invoice-0001\.pdf, which also waits in review: approve one of the two and reject the other/)
  // A later run compares with the rows already waiting.
  fs.writeFileSync(path.join(company, "documents/receipt-again.pdf"), "x")
  await readNewDocuments(company, { model: { ask: () => answer }, tiers: DEFAULTS.models, today: "2026-10-22" })
  assert.match(fs.readFileSync(path.join(company, "inbox/review/model-read-2026-10-22.csv"), "utf8"), /same payment as documents\/invoice-0001\.pdf/)
})

test("a review file with one undated row still counts all its documents as queued, so none is read twice", async () => {
  const { readNewDocuments } = await import("../src/agent/read.js")
  const dir = demo({}, {
    "entities/voorbeeld/documents/aws-notice.txt": "x",
    "entities/voorbeeld/documents/google.pdf": "x",
    "entities/voorbeeld/inbox/review/model-read-2026-10-20.csv":
      READ_HEAD + ",,Amazon Web Services,,,0.00,0.00,,,documents/aws-notice.txt,,,read by model; no clear date\n" +
      "2026-10-01,expense,Google Cloud EMEA Limited,,5697625977,20.79,0.00,,icl_verwerving,documents/google.pdf,,,read by model\n",
  })
  let calls = 0
  const r = await readNewDocuments(path.join(dir, "entities/voorbeeld"), { model: { ask() { calls++; return "{}" } }, tiers: DEFAULTS.models, today: "2026-10-21" })
  assert.equal(calls, 0, "both documents wait in review already")
  assert.equal(r.read, 0)
})

test("a configured step that did not run makes the run degraded, never ok, and the runlog names the step", async () => {
  const dir = demo({}, {})
  const e = path.join(dir, "entities/voorbeeld")
  const cfg = JSON.parse(fs.readFileSync(path.join(e, "entity.json"), "utf8"))
  cfg.accounts.push({ bank: "qonto", iban: "NL00QNTO0000000009" })
  fs.writeFileSync(path.join(e, "entity.json"), JSON.stringify(cfg))
  const r = await runAgent(dir, { today: "2026-10-20", readSecret: noSecret, noModel: true, noCommit: true, quiet: true })
  assert.deepEqual(r.errors, [])
  assert.equal(r.status, "degraded (bank fetch: no Qonto key)")
  assert.match(fs.readFileSync(path.join(dir, "runlog.md"), "utf8"), /\| 2026-10-20 \| [\d:]+ \| degraded \(bank fetch: no Qonto key\) \|/)
  // A plugin can say so too: its own source that did not run.
  const plugin = 'export default { name: "src", afterRun(ctx, result) { result.skipped.push("mail: no login") } }'
  const dir2 = demo({ plugins: ["plugins/src.mjs"] }, { "plugins/src.mjs": plugin })
  const r2 = await runAgent(dir2, { today: "2026-10-20", readSecret: noSecret, noModel: true, noCommit: true, quiet: true })
  assert.equal(r2.status, "degraded (mail: no login)")
})
