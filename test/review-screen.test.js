// The review screen: a local server, attacked the way a hostile page or a typo would. Invented data.
import { parseBookingsCsv } from "../src/import/bookings-csv.js"
import { test } from "node:test"
import assert from "node:assert/strict"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { startReview, parseCsv, csvLine, checkFields, rowSig } from "../src/agent/review.js"
import { CSV_HEAD } from "../src/agent/read.js"
import { lockPath } from "../src/agent/run.js"

const ROW = ["2026-05-21", "expense", "Leverancier B.V.", "Paper", "P-1", "121.00", "21.00", "21", "binnenland", "documents/a.pdf", "", "", 'read by model; check against the document; CHECK: Jev reads BTW type import; says "hi"\nsecond line']

function books() {
  const dir = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "fm-review-")), "books")
  const co = path.join(dir, "entities", "alfa")
  fs.mkdirSync(path.join(co, "documents"), { recursive: true })
  fs.mkdirSync(path.join(co, "inbox", "review"), { recursive: true })
  fs.writeFileSync(path.join(co, "entity.json"), JSON.stringify({ name: "Alfa B.V." }))
  fs.writeFileSync(path.join(co, "documents", "a.pdf"), "%PDF-1.4 invented")
  fs.writeFileSync(path.join(co, "rules.csv"), "match,direction,btw_type,vat_rate,bank,category,status,note\nLeverancier,expense,binnenland,21,match,,proposed,model\n")
  const q = (v) => (/[",\n]/.test(v) ? `"${v.replace(/"/g, '""')}"` : v)
  fs.writeFileSync(path.join(co, "inbox", "review", "model-read-2026-06-01.csv"), `${CSV_HEAD}\n${ROW.map(q).join(",")}\n`)
  fs.writeFileSync(path.join(dir, "finance.config.json"), "{}")
  fs.writeFileSync(path.join(dir, "secret.txt"), "not for the browser")
  return { dir, co }
}

async function withServer(fn) {
  const b = books()
  const s = await startReview(b.dir)
  const base = new URL(s.url).origin
  try {
    await fn({ ...b, s, base, cookie: `fm_review=${s.token}` })
  } finally {
    await s.close()
  }
}

const HEAD = CSV_HEAD.split(",")
const SIG = rowSig(Object.fromEntries(HEAD.map((h, i) => [h, ROW[i]])))
const body = (extra) => JSON.stringify({ entity: "alfa", file: "model-read-2026-06-01.csv", index: 0, sig: SIG, ...extra })
const fields = { date: "2026-05-21", direction: "expense", counterparty: "Leverancier B.V.", description: "Paper", invoice_number: "P-1", total: "121.00", vat: "21.00", vat_rate: "21", btw_type: "binnenland", due_date: "" }

test("CSV: a note with quotes and a line break reads back as one field, and is written on one line", () => {
  const rows = parseCsv(`a,b\n"x, ""y""\nz",2\n`)
  assert.deepEqual(rows, [["a", "b"], ['x, "y"\nz', "2"]])
  assert.equal(csvLine(['x, "y"\nz', "2"]), '"x, ""y"" z",2')
})

test("without the token nothing is shown; with it the page lists the row and the rule", async () => {
  await withServer(async ({ s, base }) => {
    assert.equal((await fetch(`${base}/`)).status, 403)
    const r = await fetch(s.url)
    assert.equal(r.status, 200)
    assert.match(r.headers.get("set-cookie"), /fm_review=.*HttpOnly; SameSite=Strict/)
    const html = await r.text()
    assert.match(html, /Leverancier B\.V\./)
    assert.match(html, /Approve rule/)
    assert.match(html, /class="note bad"/, "a gate doubt is shown in colour")
    assert.ok(!html.includes('says "hi"'), "text from a document is escaped")
  })
})

test("a write without the token header is refused, even with the cookie: another page cannot post", async () => {
  await withServer(async ({ base, cookie, co }) => {
    const r = await fetch(`${base}/approve`, { method: "POST", headers: { cookie, "Content-Type": "application/json" }, body: body({ fields }) })
    assert.equal(r.status, 403)
    assert.ok(fs.existsSync(path.join(co, "inbox/review/model-read-2026-06-01.csv")))
  })
})

test("another host name is refused: a rebound DNS name cannot reach the books", async () => {
  await withServer(async ({ s, base }) => {
    const port = new URL(base).port
    const http = await import("node:http")
    const status = await new Promise((resolve) => http.get({ host: "127.0.0.1", port, path: new URL(s.url).pathname + new URL(s.url).search, headers: { Host: `evil.example:${port}` } }, (res) => resolve(res.statusCode)))
    assert.equal(status, 403)
  })
})

test("only files inside documents/ are served", async () => {
  await withServer(async ({ base, cookie }) => {
    const get = (p) => fetch(`${base}/doc?e=alfa&p=${encodeURIComponent(p)}`, { headers: { cookie } })
    assert.equal((await get("documents/a.pdf")).status, 200)
    assert.equal((await get("../../secret.txt")).status, 404)
    assert.equal((await get("entity.json")).status, 404)
    assert.equal((await fetch(`${base}/doc?e=alfa&p=documents/a.pdf`)).status, 403, "no token")
  })
})

test("approve keeps who paid privately and the claim, so the claim module and the matcher see it", async () => {
  // Bara, 2 Dec 2026: claim rows lost their claim id when approved; the matcher then paired them with a card charge.
  await withServer(async ({ s, base, co }) => {
    const r = await fetch(`${base}/approve`, { method: "POST", headers: { "X-Token": s.token, "Content-Type": "application/json" }, body: body({ fields: { ...fields, paid_by: "Noam", claim: "NV-2026-001" } }) })
    assert.equal(r.status, 200, await r.text())
    const file = fs.readdirSync(path.join(co, "inbox")).find((f) => f.startsWith("approved-"))
    const [b] = parseBookingsCsv(fs.readFileSync(path.join(co, "inbox", file), "utf8"))
    assert.equal(b.paid_by, "Noam")
    assert.equal(b.claim, "NV-2026-001")
  })
})

test("approve: the corrected row goes to the inbox for the next run, and leaves the review", async () => {
  await withServer(async ({ s, base, co }) => {
    const r = await fetch(`${base}/approve`, { method: "POST", headers: { "X-Token": s.token, "Content-Type": "application/json" }, body: body({ fields: { ...fields, btw_type: "import", vat: "0", vat_rate: "" } }) })
    assert.equal(r.status, 200, await r.text())
    const files = fs.readdirSync(path.join(co, "inbox")).filter((f) => f.startsWith("approved-"))
    const out = parseCsv(fs.readFileSync(path.join(co, "inbox", files[0]), "utf8"))
    assert.equal(out[1][8], "import", "the person's correction wins")
    assert.equal(out[1][9], "documents/a.pdf", "the document cannot be changed")
    assert.match(out[1][12], /^approved in review \d{4}-\d{2}-\d{2}; read by model/)
    assert.ok(!fs.existsSync(path.join(co, "inbox/review/model-read-2026-06-01.csv")), "the empty review file is removed")
  })
})

test("approve refuses a row without a valid BTW type or amount, and a row that changed underneath", async () => {
  await withServer(async ({ s, base }) => {
    const post = (b) => fetch(`${base}/approve`, { method: "POST", headers: { "X-Token": s.token, "Content-Type": "application/json" }, body: b })
    assert.equal((await post(body({ fields: { ...fields, btw_type: "" } }))).status, 400)
    assert.equal((await post(body({ fields: { ...fields, total: "abc" } }))).status, 400)
    assert.equal((await post(body({ fields, sig: "0000000000000000" }))).status, 409, "a stale tab cannot approve another row")
    assert.equal((await post(body({ fields, file: "../../rules.csv" }))).status, 400)
  })
  assert.deepEqual(checkFields(fields), [])
})

test("reject: the row is kept aside and its document is never read again", async () => {
  await withServer(async ({ s, base, co }) => {
    const r = await fetch(`${base}/reject`, { method: "POST", headers: { "X-Token": s.token, "Content-Type": "application/json" }, body: body() })
    assert.equal(r.status, 200)
    const rej = fs.readdirSync(path.join(co, "inbox/review/rejected"))
    assert.equal(rej.length, 1)
    const { readNewDocuments } = await import("../src/agent/read.js")
    let asked = 0
    const res = await readNewDocuments(co, { model: { ask: () => (asked++, "{}") }, tiers: {}, today: "2026-06-02" })
    assert.equal(res.read, 0)
    assert.equal(asked, 0)
  })
})

test("approving a rule needs the click; it waits while the daily run holds the lock", async () => {
  await withServer(async ({ s, base, co, dir }) => {
    const post = (b = { entity: "alfa", match: "Leverancier", line: 2, btw_type: "binnenland" }) => fetch(`${base}/rule`, { method: "POST", headers: { "X-Token": s.token, "Content-Type": "application/json" }, body: JSON.stringify(b) })
    const lock = lockPath(dir)
    fs.writeFileSync(lock, String(process.pid))
    try {
      assert.equal((await post()).status, 423)
    } finally {
      fs.rmSync(lock, { force: true })
    }
    assert.equal((await post({ entity: "alfa", match: "Leverancier", line: 2, btw_type: "import" })).status, 409, "a different rule than the one shown")
    assert.equal((await post()).status, 200)
    assert.match(fs.readFileSync(path.join(co, "rules.csv"), "utf8"), /Leverancier,expense,binnenland,21,match,,approved/)
  })
})

test("a character split over two network chunks arrives whole", async () => {
  await withServer(async ({ s, base, co }) => {
    const http = await import("node:http")
    const payload = Buffer.from(body({ fields: { ...fields, counterparty: "Café Één B.V." } }), "utf8")
    const at = payload.indexOf(Buffer.from("é")) + 1 // between the two bytes of é
    await new Promise((resolve, reject) => {
      const req = http.request({ host: "127.0.0.1", port: new URL(base).port, path: "/approve", method: "POST", headers: { Host: new URL(base).host, "X-Token": s.token, "Content-Type": "application/json", "Content-Length": payload.length } }, (res) => (res.resume(), res.on("end", resolve)))
      req.on("error", reject)
      req.write(payload.subarray(0, at))
      setTimeout(() => req.end(payload.subarray(at)), 30)
    })
    const f = fs.readdirSync(path.join(co, "inbox")).find((x) => x.startsWith("approved-"))
    assert.match(fs.readFileSync(path.join(co, "inbox", f), "utf8"), /Café Één B\.V\./)
  })
})
