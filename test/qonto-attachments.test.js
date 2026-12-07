// Receipts attached to Qonto transactions are downloaded into documents/ by the daily fetch.
// Qonto's key must never travel to the file store's link, an attachment is downloaded once, and a
// failed download is reported and retried without losing the bank lines.
import { test } from "node:test"
import assert from "node:assert/strict"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { fetchQonto } from "../src/agent/fetch.js"
import { runAgent } from "../src/agent/run.js"
import { fetchQontoAttachment } from "../src/import/qonto.js"

const DEMO = path.resolve("examples/demo-books")
const IBAN = "NL00QNTO0000000009"
const creds = { user: "u", secret: "k" }
const S3 = "https://qonto-files.s3.eu-west-3.amazonaws.com"
const PDF = "%PDF-1.4 receipt"

/** The demo books with a Qonto account on the demo company. Returns { dir, e }. */
function books() {
  const dir = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "fm-qatt-")), "books")
  fs.cpSync(DEMO, dir, { recursive: true })
  const e = path.join(dir, "entities/voorbeeld")
  const cfg = JSON.parse(fs.readFileSync(path.join(e, "entity.json"), "utf8"))
  cfg.accounts.push({ bank: "qonto", iban: IBAN })
  fs.writeFileSync(path.join(e, "entity.json"), JSON.stringify(cfg))
  return { dir, e }
}

const tx = (id, attachment_ids, settled_at = "2026-10-19T10:00:00Z") => ({ transaction_id: id, amount_cents: 500, side: "debit", settled_at, label: "Shop", attachment_ids })
const att = (id, file_name, file_content_type = "application/pdf", extra = {}) => ({ id, url: `${S3}/${id}?X-Amz-Signature=abc`, file_name, file_content_type, file_size: "16", ...extra })

/**
 * A fake Qonto and file store. `attachments` maps id to Qonto's attachment record; `files` maps a
 * download link to its bytes (a string) or an HTTP status. Both can change between runs.
 */
function fakeQonto({ transactions, attachments = {}, files = {} }) {
  const calls = []
  const fetchImpl = async (url, opts) => {
    calls.push({ url, auth: opts?.headers?.Authorization })
    const u = new URL(url)
    const json = (body) => ({ ok: true, status: 200, json: async () => body })
    if (u.host === "thirdparty.qonto.com") {
      if (u.pathname === "/v2/transactions") return json({ transactions, meta: {} })
      if (u.pathname === "/v2/organization") return { ok: false, status: 404 }
      const a = attachments[decodeURIComponent(u.pathname.replace("/v2/attachments/", ""))]
      return a ? json({ attachment: a }) : { ok: false, status: 404 }
    }
    const f = files[url]
    if (f === undefined || typeof f === "number") return { ok: false, status: f ?? 404 }
    return { ok: true, status: 200, arrayBuffer: async () => new TextEncoder().encode(f).buffer }
  }
  const attachmentCalls = () => calls.filter((c) => c.url.includes("/v2/attachments/"))
  const downloads = () => calls.filter((c) => !c.url.startsWith("https://thirdparty.qonto.com/"))
  return { fetchImpl, calls, attachmentCalls, downloads }
}

const seenFile = (e) => path.join(e, "state", "qonto-attachments-seen.json")
const seen = (e) => JSON.parse(fs.readFileSync(seenFile(e), "utf8")).seen
const docs = (e) => fs.readdirSync(path.join(e, "documents")).filter((f) => f.startsWith("qonto-"))
const run = (e, q) => fetchQonto(e, { credentials: creds, today: "2026-10-20", fetchImpl: q.fetchImpl, clock: () => "2026-10-20T06:45:00Z" })

test("transactions without attachments make no attachment call and write no state", async () => {
  const { e } = books()
  const q = fakeQonto({ transactions: [tx("t1"), tx("t2", [])] })
  const r = await run(e, q)
  assert.equal(r.fetched, 2)
  assert.equal(q.attachmentCalls().length, 0)
  assert.deepEqual(r.attachments, { saved: [], duplicates: [], skipped: [], errors: [] })
  assert.equal(fs.existsSync(seenFile(e)), false)
})

test("a PDF and a photo are downloaded into documents/ without Qonto's key on the link; a second run asks Qonto nothing", async () => {
  const { e } = books()
  const ids = ["aaaaaaaa-1111", "bbbbbbbb-2222"]
  const q = fakeQonto({
    transactions: [tx("t1", [ids[0]]), tx("t2", [ids[1]], "2026-10-18T09:00:00Z")],
    attachments: { [ids[0]]: att(ids[0], "Invoice 42.pdf"), [ids[1]]: att(ids[1], "bon.JPG", "image/jpeg") },
    files: { [`${S3}/${ids[0]}?X-Amz-Signature=abc`]: PDF, [`${S3}/${ids[1]}?X-Amz-Signature=abc`]: "jpeg-bytes" },
  })
  const r = await run(e, q)
  assert.deepEqual(r.attachments.saved, ["documents/qonto-2026-10-19-aaaaaaaa-Invoice 42.pdf", "documents/qonto-2026-10-18-bbbbbbbb-bon.jpg"])
  assert.deepEqual(r.attachments.errors, [])
  assert.equal(fs.readFileSync(path.join(e, r.attachments.saved[0]), "utf8"), PDF)
  assert.deepEqual(q.attachmentCalls().map((c) => c.auth), ["u:k", "u:k"], "Qonto's own API gets the key")
  assert.equal(q.downloads().length, 2)
  for (const d of q.downloads()) assert.equal(d.auth, undefined, "the file store's link never gets Qonto's key")
  assert.equal(seen(e)[ids[0]].status, "saved")
  assert.equal(seen(e)[ids[0]].file, "documents/qonto-2026-10-19-aaaaaaaa-Invoice 42.pdf")
  assert.match(seen(e)[ids[0]].sha256, /^[0-9a-f]{64}$/)
  assert.equal(fs.readdirSync(path.join(e, "inbox")).some((f) => f.includes("attachments")), false, "state stays out of the inbox the import scans")
  const before = q.calls.length
  const again = await run(e, q)
  assert.equal(q.calls.slice(before).filter((c) => c.url.includes("/v2/attachments/")).length, 0)
  assert.deepEqual(again.attachments.saved, [])
  assert.equal(docs(e).length, 2)
})

test("one attachment on five fee lines is downloaded once, under the earliest date", async () => {
  const { e } = books()
  const id = "feefeefe-0001"
  const lines = [5, 4, 3, 2, 1].map((d) => tx(`fee${d}`, [id], `2026-10-1${d}T00:00:00Z`))
  const q = fakeQonto({ transactions: lines, attachments: { [id]: att(id, "Qonto fees.pdf") }, files: { [`${S3}/${id}?X-Amz-Signature=abc`]: PDF } })
  const r = await run(e, q)
  assert.equal(q.attachmentCalls().length, 1)
  assert.equal(q.downloads().length, 1)
  assert.deepEqual(r.attachments.saved, ["documents/qonto-2026-10-11-feefeefe-Qonto fees.pdf"])
})

test("a receipt already in documents/ (from Gmail) is marked a duplicate and not written again", async () => {
  const { e } = books()
  fs.writeFileSync(path.join(e, "documents", "gmail-receipt.pdf"), PDF)
  const id = "dupdupdu-0001"
  const q = fakeQonto({ transactions: [tx("t1", [id])], attachments: { [id]: att(id, "receipt.pdf") }, files: { [`${S3}/${id}?X-Amz-Signature=abc`]: PDF } })
  const r = await run(e, q)
  assert.deepEqual(r.attachments.saved, [])
  assert.deepEqual(r.attachments.duplicates, ["documents/gmail-receipt.pdf"])
  assert.deepEqual(docs(e), [])
  assert.equal(seen(e)[id].status, "duplicate")
  assert.equal(seen(e)[id].file, "documents/gmail-receipt.pdf")
})

test("two attachment ids with the same content in one run: the second is a duplicate of the first", async () => {
  const { e } = books()
  const ids = ["sameaaaa", "samebbbb"]
  const q = fakeQonto({ transactions: [tx("t1", ids)], attachments: Object.fromEntries(ids.map((id) => [id, att(id, "same.pdf")])), files: Object.fromEntries(ids.map((id) => [`${S3}/${id}?X-Amz-Signature=abc`, PDF])) })
  const r = await run(e, q)
  assert.deepEqual(r.attachments.saved, ["documents/qonto-2026-10-19-sameaaaa-same.pdf"])
  assert.deepEqual(r.attachments.duplicates, ["documents/qonto-2026-10-19-sameaaaa-same.pdf"])
  assert.deepEqual(docs(e), ["qonto-2026-10-19-sameaaaa-same.pdf"])
})

test("an attachment id with a folder part is made safe in the file name", async () => {
  const { e } = books()
  const id = "../x/../y"
  const q = fakeQonto({ transactions: [tx("t1", [id])], attachments: { [id]: att(id, "a.pdf", "application/pdf", { url: `${S3}/plain` }) }, files: { [`${S3}/plain`]: PDF } })
  const r = await run(e, q)
  assert.deepEqual(r.attachments.errors, [])
  assert.deepEqual(r.attachments.saved, ["documents/qonto-2026-10-19----x-----a.pdf"])
})

test("a file name from Qonto never leaves documents/ and never overwrites a file", async () => {
  const { e } = books()
  const ids = ["trav0001", "trav0002", "trav0003", "trav0004", "trav0005"]
  const names = ["../../evil.pdf", "..\\..\\evil.pdf", "../../..", "inv:oice*?<x>|.pdf", `${"a".repeat(200)}.pdf`]
  const files = Object.fromEntries(ids.map((id, i) => [`${S3}/${id}?X-Amz-Signature=abc`, `${PDF} ${i}`]))
  const q = fakeQonto({ transactions: [tx("t1", ids)], attachments: Object.fromEntries(ids.map((id, i) => [id, att(id, names[i])])), files })
  fs.writeFileSync(path.join(e, "documents", "qonto-2026-10-19-trav0001-evil.pdf"), "someone else's")
  const r = await run(e, q)
  assert.deepEqual(r.attachments.saved, ["documents/qonto-2026-10-19-trav0001-evil-2.pdf", "documents/qonto-2026-10-19-trav0002-evil.pdf", "documents/qonto-2026-10-19-trav0003-attachment.pdf", "documents/qonto-2026-10-19-trav0004-inv-oice-x-.pdf", `documents/qonto-2026-10-19-trav0005-${"a".repeat(60)}.pdf`])
  assert.equal(fs.readFileSync(path.join(e, "documents", "qonto-2026-10-19-trav0001-evil.pdf"), "utf8"), "someone else's")
  assert.equal(fs.existsSync(path.join(e, "..", "evil.pdf")), false)
  assert.equal(fs.existsSync(path.join(e, "..", "..", "evil.pdf")), false)
})

test("a download link that is not https is refused before any download, and is not remembered", async () => {
  const { e } = books()
  const ids = ["httpevil", "fileetcp", "notaurl0"]
  const q = fakeQonto({
    transactions: [tx("t1", ids)],
    attachments: {
      [ids[0]]: att(ids[0], "a.pdf", "application/pdf", { url: "http://evil.example/a.pdf" }),
      [ids[1]]: att(ids[1], "a.pdf", "application/pdf", { url: "file:///etc/passwd" }),
      [ids[2]]: att(ids[2], "a.pdf", "application/pdf", { url: "not a url" }),
    },
  })
  const r = await run(e, q)
  assert.equal(r.attachments.errors.length, 3)
  assert.match(r.attachments.errors[0], /httpevil: refused a download link over http:.*next run tries it again/)
  assert.match(r.attachments.errors[1], /fileetcp: refused a download link over file:/)
  assert.match(r.attachments.errors[2], /notaurl0: the download link is not a URL/)
  assert.equal(q.downloads().length, 0)
  assert.deepEqual(seen(e), {})
})

test("a type the reader cannot read is skipped without a download and remembered; a name without extension takes it from the content type", async () => {
  const { e } = books()
  const ids = ["zipzipzi", "octetstr", "pngnoext"]
  const q = fakeQonto({
    transactions: [tx("t1", ids)],
    attachments: { [ids[0]]: att(ids[0], "bundle.zip", "application/zip"), [ids[1]]: att(ids[1], "blob", "application/octet-stream"), [ids[2]]: att(ids[2], "scan", "image/png") },
    files: { [`${S3}/${ids[2]}?X-Amz-Signature=abc`]: "png-bytes" },
  })
  const r = await run(e, q)
  assert.equal(r.attachments.skipped.length, 2)
  assert.deepEqual([seen(e)[ids[0]].status, seen(e)[ids[1]].status], ["unsupported", "unsupported"])
  assert.deepEqual(r.attachments.saved, ["documents/qonto-2026-10-19-pngnoext-scan.png"])
  assert.equal(q.downloads().length, 1)
  assert.deepEqual(r.attachments.errors, [])
})

test("a too large, empty or failed download is an error that keeps the bank lines, is not remembered, and succeeds on the next run", async () => {
  const { e } = books()
  const ids = ["bigbigbi", "emptyemp", "fivehund", "qontodwn"]
  const link = (id) => `${S3}/${id}?X-Amz-Signature=abc`
  const attachments = { [ids[0]]: att(ids[0], "big.pdf", "application/pdf", { file_size: String(26 * 1024 * 1024) }), [ids[1]]: att(ids[1], "empty.pdf"), [ids[2]]: att(ids[2], "five.pdf") }
  const files = { [link(ids[1])]: "", [link(ids[2])]: 500 }
  const q = fakeQonto({ transactions: [tx("t1", ids)], attachments, files })
  const r = await run(e, q)
  assert.equal(r.fetched, 1, "the bank lines are fetched")
  assert.ok(fs.existsSync(r.files[0]), "and saved")
  assert.equal(r.attachments.errors.length, 4)
  assert.match(r.attachments.errors[0], /bigbigbi: 27262976 bytes, over the limit of 26214400/)
  assert.match(r.attachments.errors[1], /emptyemp: the download was empty/)
  assert.match(r.attachments.errors[2], /fivehund: HTTP 500 on the download link/)
  assert.match(r.attachments.errors[3], /qontodwn: HTTP 404; not saved, the next run tries it again/)
  assert.equal(q.downloads().length, 2, "the stated size stops the large one before its download")
  assert.deepEqual(seen(e), {})

  attachments[ids[0]].file_size = "16"
  attachments[ids[3]] = att(ids[3], "late.pdf")
  for (const [i, id] of ids.entries()) files[link(id)] = `${PDF} ${i}`
  const retry = await run(e, q)
  assert.deepEqual(retry.attachments.errors, [])
  assert.equal(retry.attachments.saved.length, 4)
  assert.deepEqual(Object.values(seen(e)).map((s) => s.status), ["saved", "saved", "saved", "saved"])
})

test("a download larger than the limit is refused after reading, whatever Qonto stated", async () => {
  const fetchImpl = async (url) =>
    url.startsWith("https://thirdparty.qonto.com/")
      ? { ok: true, json: async () => ({ attachment: { url: `${S3}/x`, file_name: "a.pdf", file_size: "1" } }) }
      : { ok: true, arrayBuffer: async () => new Uint8Array(11).buffer }
  await assert.rejects(fetchQontoAttachment({ login: "u", secretKey: "k", id: "x", fetchImpl, maxBytes: 10 }), /11 bytes, over the limit of 10/)
  assert.equal((await fetchQontoAttachment({ login: "u", secretKey: "k", id: "x", fetchImpl, maxBytes: 11 })).bytes.length, 11)
  await assert.rejects(fetchQontoAttachment({ login: "u", secretKey: "", id: "x", fetchImpl }), /login and secret key are required/)
  await assert.rejects(fetchQontoAttachment({ login: "u", secretKey: "k", id: "", fetchImpl }), /no id/)
  await assert.rejects(fetchQontoAttachment({ login: "u", secretKey: "k", id: "x", fetchImpl: async () => ({ ok: true, json: async () => ({ attachment: {} }) }) }), /no download link/)
})

test("a damaged seen file is reported with its fix, and the bank lines still arrive", async () => {
  const { e } = books()
  fs.mkdirSync(path.join(e, "state"), { recursive: true })
  fs.writeFileSync(seenFile(e), "{not json")
  const q = fakeQonto({ transactions: [tx("t1", ["aaaa"])], attachments: { aaaa: att("aaaa", "a.pdf") }, files: { [`${S3}/aaaa?X-Amz-Signature=abc`]: PDF } })
  const r = await run(e, q)
  assert.equal(r.fetched, 1)
  assert.match(r.attachments.errors[0], /is damaged .*repair it, or remove it/)
  assert.equal(q.attachmentCalls().length, 0)
})

test("the daily run names the attachments it saved and reports a failed one as an error", async () => {
  const { dir, e } = books()
  const ids = ["goodgood", "badbadba"]
  const q = fakeQonto({
    transactions: [tx("t1", ids)],
    attachments: { [ids[0]]: att(ids[0], "good.pdf"), [ids[1]]: att(ids[1], "bad.pdf") },
    files: { [`${S3}/${ids[0]}?X-Amz-Signature=abc`]: PDF, [`${S3}/${ids[1]}?X-Amz-Signature=abc`]: 403 },
  })
  const r = await runAgent(dir, { today: "2026-10-20", readSecret: () => creds, fetchImpl: q.fetchImpl, noCommit: true })
  assert.ok(r.summary.some((x) => /fetched 1 Qonto transactions, 1 attachment\(s\)/.test(x)), r.summary.join("\n"))
  assert.ok(r.errors.some((x) => /^voorbeeld qonto attachment: Qonto attachment badbadba: HTTP 403 on the download link/.test(x)), r.errors.join("\n"))
  assert.match(r.status, /^ERROR/)
  assert.ok(fs.existsSync(path.join(e, "documents", "qonto-2026-10-19-goodgood-good.pdf")))
})

test("an https download link to this machine (loopback) is refused before any download", async () => {
  for (const link of ["https://127.0.0.1/a.pdf", "https://127.8.9.10:8443/a.pdf", "https://localhost/a.pdf", "https://[::1]/a.pdf"]) {
    const calls = []
    const fetchImpl = async (url) => {
      calls.push(url)
      return url.startsWith("https://thirdparty.qonto.com/")
        ? { ok: true, status: 200, json: async () => ({ attachment: { url: link, file_name: "a.pdf", file_content_type: "application/pdf", file_size: "16" } }) }
        : { ok: true, status: 200, arrayBuffer: async () => new TextEncoder().encode(PDF).buffer }
    }
    await assert.rejects(fetchQontoAttachment({ login: "u", secretKey: "k", id: "loop", fetchImpl }), /Qonto attachment loop/, `${link} was accepted`)
    assert.deepEqual(calls, ["https://thirdparty.qonto.com/v2/attachments/loop"], `${link} was downloaded`)
  }
})

test("a download link that redirects to http on this machine is not followed", async () => {
  const fetchImpl = async (url, opts) => {
    if (url.startsWith("https://thirdparty.qonto.com/")) {
      return { ok: true, status: 200, json: async () => ({ attachment: { url: `${S3}/r?X-Amz-Signature=abc`, file_name: "a.pdf", file_content_type: "application/pdf", file_size: "16" } }) }
    }
    // How fetch handles a 302 to http://127.0.0.1:2375/secret, per redirect mode.
    if (opts?.redirect === "error") throw new TypeError("fetch failed: unexpected redirect")
    if (opts?.redirect === "manual") return { ok: false, status: 0, type: "opaqueredirect", url, redirected: false, arrayBuffer: async () => new ArrayBuffer(0) }
    return { ok: true, status: 200, redirected: true, url: "http://127.0.0.1:2375/secret", arrayBuffer: async () => new TextEncoder().encode("internal secret").buffer }
  }
  await assert.rejects(fetchQontoAttachment({ login: "u", secretKey: "k", id: "r", fetchImpl }))
})

test("a download that throws (network down) is an error for that id only; the bank lines and the other attachment are saved", async () => {
  const { e } = books()
  const ids = ["netokkk1", "netfail2"]
  const link = (id) => `${S3}/${id}?X-Amz-Signature=abc`
  const q = fakeQonto({ transactions: [tx("t1", ids)], attachments: Object.fromEntries(ids.map((id) => [id, att(id, `${id}.pdf`)])), files: { [link(ids[0])]: PDF, [link(ids[1])]: `${PDF} 2` } })
  const fetchImpl = async (url, opts) => {
    if (url === link(ids[1])) throw new TypeError("fetch failed")
    return q.fetchImpl(url, opts)
  }
  const r = await fetchQonto(e, { credentials: creds, today: "2026-10-20", fetchImpl, clock: () => "2026-10-20T06:45:00Z" })
  assert.equal(r.fetched, 1)
  assert.ok(fs.existsSync(r.files[0]))
  assert.deepEqual(r.attachments.saved, ["documents/qonto-2026-10-19-netokkk1-netokkk1.pdf"])
  assert.equal(r.attachments.errors.length, 1)
  assert.match(r.attachments.errors[0], /^Qonto attachment netfail2: fetch failed; not saved, the next run tries it again$/)
  assert.deepEqual(Object.keys(seen(e)), [ids[0]])
})

test("the seen file round-trips across runs: a run keeps earlier ids, retries only the failed one and adds new ones", async () => {
  const { e } = books()
  const [a, b, c] = ["mixaaaa1", "mixbbbb2", "mixcccc3"]
  const link = (id) => `${S3}/${id}?X-Amz-Signature=abc`
  const transactions = [tx("t1", [a, b])]
  const attachments = { [a]: att(a, "a.pdf"), [b]: att(b, "b.pdf"), [c]: att(c, "c.pdf") }
  const files = { [link(a)]: PDF, [link(b)]: 500 }
  const q = fakeQonto({ transactions, attachments, files })

  const first = await run(e, q)
  assert.deepEqual(first.attachments.saved, [`documents/qonto-2026-10-19-${a}-a.pdf`])
  assert.equal(first.attachments.errors.length, 1)
  const aEntry = seen(e)[a]
  assert.deepEqual(Object.keys(seen(e)), [a])

  files[link(b)] = `${PDF} b`
  files[link(c)] = `${PDF} c`
  transactions.push(tx("t2", [c], "2026-10-19T12:00:00Z"))
  const before = q.calls.length
  const second = await run(e, q)
  const asked = q.calls.slice(before).filter((x) => x.url.includes("/v2/attachments/")).map((x) => decodeURIComponent(x.url.split("/v2/attachments/")[1]))
  assert.deepEqual(asked.sort(), [b, c])
  assert.deepEqual(second.attachments.errors, [])
  assert.deepEqual(Object.keys(seen(e)).sort(), [a, b, c])
  assert.deepEqual(seen(e)[a], aEntry)
  assert.equal(docs(e).length, 3)
})

test("with the seen file lost, a file this pull saved before is found by content and not written a second time", async () => {
  const { e } = books()
  const id = "lostlost"
  const q = fakeQonto({ transactions: [tx("t1", [id])], attachments: { [id]: att(id, "a.pdf") }, files: { [`${S3}/${id}?X-Amz-Signature=abc`]: PDF } })
  const first = await run(e, q)
  assert.deepEqual(first.attachments.saved, [`documents/qonto-2026-10-19-${id}-a.pdf`])

  fs.rmSync(seenFile(e))
  const second = await run(e, q)
  assert.deepEqual(second.attachments.saved, [])
  assert.deepEqual(second.attachments.duplicates, [`documents/qonto-2026-10-19-${id}-a.pdf`])
  assert.deepEqual(docs(e), [`qonto-2026-10-19-${id}-a.pdf`])
  assert.equal(seen(e)[id].status, "duplicate")
  assert.equal(seen(e)[id].file, `documents/qonto-2026-10-19-${id}-a.pdf`)
})

test("a transaction date from Qonto cannot put an attachment outside documents/ or into a subfolder of it", async () => {
  const { e } = books()
  const ids = ["datetrv1", "dateslh2"]
  const link = (id) => `${S3}/${id}?X-Amz-Signature=abc`
  const q = fakeQonto({
    transactions: [tx("t1", [ids[0]], "../../../x"), tx("t2", [ids[1]], "2026/10/19")],
    attachments: { [ids[0]]: att(ids[0], "a.pdf"), [ids[1]]: att(ids[1], "b.pdf") },
    files: { [link(ids[0])]: `${PDF} 1`, [link(ids[1])]: `${PDF} 2` },
  })
  const documents = path.join(e, "documents")
  const dirsIn = (d) => fs.readdirSync(d, { withFileTypes: true }).filter((f) => f.isDirectory()).map((f) => f.name).sort()
  const entityBefore = new Set(fs.readdirSync(e))
  const parentBefore = new Set(fs.readdirSync(path.join(e, "..")))
  const docDirsBefore = dirsIn(documents)
  const r = await run(e, q)
  assert.equal(r.attachments.saved.length + r.attachments.errors.length, 2)
  for (const s of r.attachments.saved) assert.equal(path.dirname(path.resolve(e, s)), documents, `${s} is not directly in documents/`)
  assert.deepEqual(fs.readdirSync(e).filter((f) => !entityBefore.has(f) && f !== "state"), [], "a file landed in the company folder")
  assert.deepEqual(fs.readdirSync(path.join(e, "..")).filter((f) => !parentBefore.has(f)), [], "a file landed next to the company")
  assert.deepEqual(dirsIn(documents), docDirsBefore, "a subfolder was made in documents/")
})

test("a download that rejects with a non-Error value fails only that id; the next id is still saved and remembered", async () => {
  const { e } = books()
  const ids = ["oddfail1", "oddokay2"]
  const link = (id) => `${S3}/${id}?X-Amz-Signature=abc`
  const q = fakeQonto({ transactions: [tx("t1", ids)], attachments: Object.fromEntries(ids.map((id) => [id, att(id, `${id}.pdf`)])), files: { [link(ids[1])]: PDF } })
  const fetchImpl = async (url, opts) => {
    if (url === link(ids[0])) throw "socket hang up"
    return q.fetchImpl(url, opts)
  }
  const r = await fetchQonto(e, { credentials: creds, today: "2026-10-20", fetchImpl, clock: () => "2026-10-20T06:45:00Z" })
  assert.equal(r.fetched, 1)
  assert.ok(fs.existsSync(r.files[0]))
  assert.deepEqual(r.attachments.saved, [`documents/qonto-2026-10-19-${ids[1]}-${ids[1]}.pdf`])
  assert.equal(r.attachments.errors.length, 1)
  assert.match(r.attachments.errors[0], /oddfail1/)
  assert.deepEqual(Object.keys(seen(e)), [ids[1]])
})

test("each company keeps its own seen list and content check: a receipt another company holds is still saved here", async () => {
  const { dir, e } = books()
  const e2 = path.join(dir, "entities", "tweede")
  fs.cpSync(e, e2, { recursive: true })
  const id = "sharedid"
  const link = `${S3}/${id}?X-Amz-Signature=abc`
  const mk = () => fakeQonto({ transactions: [tx("t1", [id])], attachments: { [id]: att(id, "r.pdf") }, files: { [link]: PDF } })
  const first = await run(e, mk())
  assert.deepEqual(first.attachments.saved, [`documents/qonto-2026-10-19-${id}-r.pdf`])
  const q2 = mk()
  const second = await run(e2, q2)
  assert.equal(q2.attachmentCalls().length, 1, "the other company's seen list counted here")
  assert.deepEqual(second.attachments.duplicates, [], "the other company's documents/ counted here")
  assert.deepEqual(second.attachments.saved, [`documents/qonto-2026-10-19-${id}-r.pdf`])
  assert.equal(fs.readFileSync(path.join(e2, second.attachments.saved[0]), "utf8"), PDF)
  assert.deepEqual(Object.keys(seen(e2)), [id])
})

test("loopback written another way (decimal, hex, short, mapped IPv6, long IPv6, trailing dot, upper case, 0.0.0.0) is refused before any download", async () => {
  const links = [
    "https://2130706433/a.pdf", "https://0x7f.1/a.pdf", "https://127.1/a.pdf",
    "https://[::ffff:127.0.0.1]/a.pdf", "https://[0:0:0:0:0:0:0:1]/a.pdf",
    "https://localhost./a.pdf", "https://LOCALHOST/a.pdf", "https://a.localhost/a.pdf",
    "https://0.0.0.0/a.pdf", "https://0/a.pdf", "https://[::]/a.pdf",
  ]
  for (const link of links) {
    const calls = []
    const fetchImpl = async (url) => {
      calls.push(url)
      return url.startsWith("https://thirdparty.qonto.com/")
        ? { ok: true, status: 200, json: async () => ({ attachment: { url: link, file_name: "a.pdf", file_content_type: "application/pdf", file_size: "16" } }) }
        : { ok: true, status: 200, arrayBuffer: async () => new TextEncoder().encode(PDF).buffer }
    }
    await assert.rejects(fetchQontoAttachment({ login: "u", secretKey: "k", id: "loop", fetchImpl }), /Qonto attachment loop/, `${link} was accepted`)
    assert.deepEqual(calls, ["https://thirdparty.qonto.com/v2/attachments/loop"], `${link} was downloaded`)
  }
})

test("the stated size is held against maxBytes before the download, exactly at the limit and for the 25 MB default", async () => {
  const cases = [[10, 10, true], [11, 10, false], [25 * 1024 * 1024, undefined, true], [25 * 1024 * 1024 + 1, undefined, false]]
  for (const [size, max, goes] of cases) {
    let downloads = 0
    const fetchImpl = async (url) =>
      url.startsWith("https://thirdparty.qonto.com/")
        ? { ok: true, status: 200, json: async () => ({ attachment: { url: `${S3}/s`, file_name: "a.pdf", file_content_type: "application/pdf", file_size: String(size) } }) }
        : (downloads++, { ok: true, status: 200, arrayBuffer: async () => new Uint8Array(1).buffer })
    const p = fetchQontoAttachment({ login: "u", secretKey: "k", id: "s", fetchImpl, ...(max ? { maxBytes: max } : {}) })
    if (goes) assert.equal((await p).bytes.length, 1, `size ${size}, max ${max}`)
    else await assert.rejects(p, /over the limit/, `size ${size}, max ${max}`)
    assert.equal(downloads, goes ? 1 : 0, `size ${size}, max ${max}`)
  }
})

test("a shared attachment goes under the earliest date in every line order, with emitted_at when settled_at is missing", async () => {
  const id = "orderind"
  const lines = [
    { transaction_id: "a", amount_cents: 1, side: "debit", settled_at: "2026-10-15T00:00:00Z", attachment_ids: [id] },
    { transaction_id: "b", amount_cents: 1, side: "debit", settled_at: null, emitted_at: "2026-10-03T23:00:00Z", attachment_ids: [id] },
    { transaction_id: "c", amount_cents: 1, side: "debit", settled_at: "2026-10-09T00:00:00Z", attachment_ids: [id] },
  ]
  for (const order of [[0, 1, 2], [0, 2, 1], [1, 0, 2], [1, 2, 0], [2, 0, 1], [2, 1, 0]]) {
    const { e } = books()
    const q = fakeQonto({ transactions: order.map((i) => lines[i]), attachments: { [id]: att(id, "f.pdf") }, files: { [`${S3}/${id}?X-Amz-Signature=abc`]: PDF } })
    const r = await run(e, q)
    assert.deepEqual(r.attachments.saved, [`documents/qonto-2026-10-03-${id}-f.pdf`], `order ${order}`)
    assert.equal(q.attachmentCalls().length, 1, `order ${order}`)
    assert.equal(q.downloads().length, 1, `order ${order}`)
  }
})

test("no .tmp is left in documents/ or state/ after a run, and a .tmp left by a crash is not taken for a known receipt", async () => {
  const { e } = books()
  const crashed = "qonto-2026-10-19-oldcrash-a.pdf.tmp"
  fs.writeFileSync(path.join(e, "documents", crashed), PDF)
  const id = "tmpcheck"
  const q = fakeQonto({ transactions: [tx("t1", [id])], attachments: { [id]: att(id, "a.pdf") }, files: { [`${S3}/${id}?X-Amz-Signature=abc`]: PDF } })
  const r = await run(e, q)
  assert.deepEqual(r.attachments.duplicates, [])
  assert.deepEqual(r.attachments.saved, [`documents/qonto-2026-10-19-${id}-a.pdf`])
  const left = [...fs.readdirSync(path.join(e, "documents")), ...fs.readdirSync(path.join(e, "state"))].filter((f) => f.endsWith(".tmp") && f !== crashed)
  assert.deepEqual(left, [])
  assert.equal(seen(e)[id].status, "saved")
})
