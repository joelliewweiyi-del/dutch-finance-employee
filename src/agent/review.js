// The review screen: every booking the model read, next to its document, with Approve and
// Reject; and every proposed rule with Approve. A local web page; nothing leaves the computer.
//
//   fm agent review <books> [--port 4377] [--open]
//
// Approve writes the row, as the person corrected it, to <entity>/inbox/approved-<date>.csv; the
// next run imports it like any bookings file. Reject moves the row to inbox/review/rejected/, so
// the document is not read again. Nothing is approved without a click.
//
// Safety: it listens on 127.0.0.1 only; every request needs the random token from the start URL
// (kept in a same-site cookie); every write also needs it in a header, so another web page cannot
// post to it; only files inside a company's documents/ folder are served; and a write waits while
// the daily run holds the lock.
import fs from "node:fs"
import path from "node:path"
import http from "node:http"
import crypto from "node:crypto"
import { spawn } from "node:child_process"
import { loadBooks } from "./config.js"
import { loadEntity } from "../entity.js"
import { readRules, writeRules } from "../rules.js"
import { BTW_TYPES } from "../btw.js"
import { parseAmount } from "../money.js"
import { takeLock } from "./run.js"
import { CSV_HEAD } from "./read.js"

const FIELDS = CSV_HEAD.split(",")
const EDITABLE = ["date", "direction", "counterparty", "description", "invoice_number", "total", "vat", "vat_rate", "btw_type", "due_date"]
const OPTIONAL = ["description", "invoice_number", "vat_rate", "due_date"]

/** CSV text to rows of fields. Quoted fields may hold commas, quotes and line breaks. */
export function parseCsv(text) {
  const rows = []
  let row = []
  let cell = ""
  let quoted = false
  for (let i = 0; i < text.length; i++) {
    const ch = text[i]
    if (quoted) {
      if (ch === '"' && text[i + 1] === '"') (cell += '"'), i++
      else if (ch === '"') quoted = false
      else cell += ch
    } else if (ch === '"') quoted = true
    else if (ch === ",") row.push(cell), (cell = "")
    else if (ch === "\n" || ch === "\r") {
      if (ch === "\r" && text[i + 1] === "\n") i++
      row.push(cell), rows.push(row), (row = []), (cell = "")
    } else cell += ch
  }
  if (cell !== "" || row.length) row.push(cell), rows.push(row)
  return rows.filter((r) => r.some((c) => c.trim() !== ""))
}

/** One CSV line; a line break inside a field becomes a space, so line-based readers stay safe. */
export const csvLine = (values) => values.map((v) => String(v ?? "").replace(/[\r\n]+/g, " ")).map((v) => (/[",]/.test(v) ? `"${v.replace(/"/g, '""')}"` : v)).join(",")

/** A fingerprint of a row's exact contents: two rows of one document never share it. */
export const rowSig = (row) => crypto.createHash("sha1").update(csvLine(FIELDS.map((f) => row[f]))).digest("hex").slice(0, 16)

function readReviewFile(file) {
  const [head, ...rows] = parseCsv(fs.readFileSync(file, "utf8"))
  return rows.map((r) => Object.fromEntries(head.map((h, i) => [h, r[i] ?? ""])))
}

function writeReviewFile(file, records) {
  if (!records.length) return fs.rmSync(file, { force: true })
  fs.writeFileSync(file, [CSV_HEAD, ...records.map((r) => csvLine(FIELDS.map((f) => r[f])))].join("\n") + "\n", "utf8")
}

/** Every row waiting for review and every proposed rule, per company. */
export function reviewItems(books) {
  return books.entities.map((dir) => {
    const e = loadEntity(dir)
    const reviewDir = path.join(e.p.inbox, "review")
    const files = fs.existsSync(reviewDir) ? fs.readdirSync(reviewDir).filter((f) => f.endsWith(".csv")).sort() : []
    const rows = files.flatMap((file) => readReviewFile(path.join(reviewDir, file)).map((row, index) => ({ file, index, row })))
    return { id: path.basename(dir), dir, name: e.config.name, rows, rules: e.rules.filter((r) => r.status === "proposed") }
  })
}

/** Check a person's corrected fields. Returns [clean, problems]. */
export function checkFields(f) {
  const problems = []
  if (!/^\d{4}-\d{2}-\d{2}$/.test(f.date || "")) problems.push("date must be YYYY-MM-DD")
  if (!["income", "expense"].includes(f.direction)) problems.push("direction must be income or expense")
  if (!String(f.counterparty || "").trim()) problems.push("counterparty is empty")
  if (!BTW_TYPES.includes(f.btw_type)) problems.push(`BTW type must be one of ${BTW_TYPES.join(", ")}`)
  for (const k of ["total", "vat"]) {
    try {
      parseAmount(String(f[k] ?? (k === "vat" ? "0" : "")))
    } catch {
      problems.push(`${k} is not an amount`)
    }
  }
  if (f.vat_rate !== "" && f.vat_rate !== undefined && !Number.isFinite(Number(String(f.vat_rate).replace(",", ".")))) problems.push("vat_rate is not a number")
  if (f.due_date && !/^\d{4}-\d{2}-\d{2}$/.test(f.due_date)) problems.push("due date must be YYYY-MM-DD")
  return problems
}

const today = () => new Date().toISOString().slice(0, 10)

/** Take one row out of a review file, after checking it is still the row the person saw. */
function takeRow(entityDir, file, index, sig) {
  if (!/^[\w.-]+\.csv$/.test(file)) throw httpError(400, "bad file name")
  const full = path.join(entityDir, "inbox", "review", file)
  if (!fs.existsSync(full)) throw httpError(409, "this review file is gone; reload the page")
  const records = readReviewFile(full)
  const row = records[index]
  if (!row || rowSig(row) !== sig) throw httpError(409, "the review file changed; reload the page")
  records.splice(index, 1)
  return { row, rest: () => writeReviewFile(full, records) }
}

function appendCsv(file, values) {
  fs.mkdirSync(path.dirname(file), { recursive: true })
  if (!fs.existsSync(file)) fs.writeFileSync(file, CSV_HEAD + "\n", "utf8")
  fs.appendFileSync(file, csvLine(values) + "\n", "utf8")
}

const httpError = (status, message) => Object.assign(new Error(message), { status })

/** The actions, on the books, under the run lock. Exported for tests. */
export function act(books, action, body) {
  const company = books.entities.find((d) => path.basename(d) === body.entity)
  if (!company) throw httpError(400, "unknown company")
  const release = takeLock(books.dir)
  if (!release) throw httpError(423, "the daily run is busy; try again in a minute")
  try {
    if (action === "approve") {
      const problems = checkFields(body.fields || {})
      if (problems.length) throw httpError(400, problems.join("; "))
      const { row, rest } = takeRow(company, body.file, body.index, body.sig)
      const f = { ...row, ...Object.fromEntries(EDITABLE.map((k) => [k, body.fields[k] ?? row[k]])), status: "", note: `approved in review ${today()}; ${row.note}` }
      appendCsv(path.join(company, "inbox", `approved-${today()}.csv`), FIELDS.map((k) => f[k]))
      rest()
      return { ok: true }
    }
    if (action === "reject") {
      const { row, rest } = takeRow(company, body.file, body.index, body.sig)
      appendCsv(path.join(company, "inbox", "review", "rejected", `rejected-${today()}.csv`), FIELDS.map((k) => (k === "note" ? `rejected in review ${today()}; ${row.note}` : row[k])))
      rest()
      return { ok: true }
    }
    if (action === "rule") {
      const file = path.join(company, "rules.csv")
      const rules = readRules(file)
      // Exactly the rule the person saw: its line, its match and its BTW type, still proposed.
      const hit = rules.find((r) => r.line === body.line && r.match === body.match && (r.btw_type || r.bank) === body.btw_type && r.status === "proposed")
      if (!hit) throw httpError(409, "that rule changed; reload the page")
      hit.status = "approved"
      writeRules(file, rules)
      return { ok: true }
    }
    throw httpError(404, "unknown action")
  } finally {
    release()
  }
}

const esc = (s) => String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c])

export function renderPage(items, token) {
  const total = items.reduce((t, c) => t + c.rows.length + c.rules.length, 0)
  const input = (k, v) =>
    k === "btw_type"
      ? `<select name="${k}">${["", ...BTW_TYPES].map((t) => `<option${t === v ? " selected" : ""}>${t}</option>`).join("")}</select>`
      : k === "direction"
        ? `<select name="${k}">${["expense", "income"].map((t) => `<option${t === v ? " selected" : ""}>${t}</option>`).join("")}</select>`
        : `<input name="${k}" value="${esc(v)}"${OPTIONAL.includes(k) ? ' placeholder="optional"' : ""}>`
  const rowCard = (c, it) => {
    const r = it.row
    const check = /CHECK:|second check failed/.test(r.note) ? "bad" : /checked twice/.test(r.note) ? "ok" : ""
    const doc = r.document.split("|")[0]
    return `<article class="item" data-entity="${esc(c.id)}" data-file="${esc(it.file)}" data-index="${it.index}" data-sig="${rowSig(r)}">
  <iframe src="/doc?e=${encodeURIComponent(c.id)}&p=${encodeURIComponent(doc)}#navpanes=0&view=FitH" title="${esc(doc)}"></iframe>
  <div class="fields">
    <div class="doc">${esc(r.document)}</div>
    <p class="note ${check}">${esc(r.note)}</p>
    <div class="grid">${EDITABLE.map((k) => `<label>${k.replace("_", " ")}${input(k, r[k])}</label>`).join("")}</div>
    <div class="buttons"><button class="approve">Approve</button><button class="reject">Reject</button><span class="msg"></span></div>
  </div>
</article>`
  }
  const ruleRow = (c, r) => `<li data-entity="${esc(c.id)}" data-match="${esc(r.match)}" data-line="${r.line}" data-btw="${esc(r.btw_type || r.bank)}"><b>${esc(r.match)}</b> <span class="chip">${esc(r.direction)} · ${esc(r.btw_type || r.bank)}${r.vat_rate ? ` · ${esc(r.vat_rate)}%` : ""}</span> <span class="muted">${esc(r.note)}</span> <button class="rule">Approve rule</button><span class="msg"></span></li>`
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><title>Review (${total})</title><meta name="viewport" content="width=device-width,initial-scale=1">
<style>
:root{--ink:#14161a;--mute:#6b7280;--line:#e6e8ec;--bg:#f6f7f9;--ok:#16a34a;--okb:#e8f6ee;--bad:#b45309;--badb:#fdf3e2;--acc:#2f5bea}
*{box-sizing:border-box}body{margin:0;background:var(--bg);color:var(--ink);font:14px/1.45 system-ui,-apple-system,"Segoe UI",sans-serif}
main{max-width:1280px;margin:0 auto;padding:24px}h1{font-size:22px;margin:0 0 4px}h2{font-size:17px;margin:26px 0 10px}.muted{color:var(--mute)}
.item{display:grid;grid-template-columns:1.1fr 1fr;gap:16px;background:#fff;border:1px solid var(--line);border-radius:14px;padding:14px;margin-bottom:14px}
iframe{width:100%;height:520px;border:1px solid var(--line);border-radius:8px;background:#fafafa}
.doc{font:12px ui-monospace,Consolas,monospace;color:var(--mute);word-break:break-all}.note{font-size:14px;padding:10px 12px;border-radius:8px;background:var(--bg);color:var(--ink)}.note.ok{background:var(--okb)}.note.bad{background:var(--badb)}
.grid{display:grid;grid-template-columns:1fr 1fr;gap:8px 12px}label{display:flex;flex-direction:column;font-size:11px;color:var(--mute);text-transform:uppercase;letter-spacing:.04em}
input,select{appearance:auto;font:14px system-ui;padding:6px 8px;border:1px solid var(--line);border-radius:6px;margin-top:3px;color:var(--ink);text-transform:none;letter-spacing:0}
.buttons{margin-top:12px;display:flex;gap:8px;align-items:center}button{font:600 14px system-ui;padding:8px 14px;border-radius:8px;border:1px solid var(--line);background:#fff;cursor:pointer}button.approve,button.rule{background:var(--ink);color:#fff;border-color:var(--ink)}
.msg{font-size:13px;color:var(--bad)}.rules{list-style:none;padding:0;margin:0}.rules li{background:#fff;border:1px solid var(--line);border-radius:10px;padding:10px 12px;margin-bottom:8px}.rules button{margin-left:8px;padding:4px 10px;font-size:13px}
.chip{font-size:12px;padding:2px 8px;border-radius:999px;background:#eef0f3;color:var(--mute)}.empty{background:#fff;border:1px solid var(--line);border-radius:14px;padding:18px}
</style></head><body><main>
<h1>Review</h1><div class="muted">${total ? `${total} item(s) wait for you. Approve writes the row to the inbox; the next run books it.` : "Nothing waits for you."} Only what you approve here enters the books.</div>
${items.map((c) => (c.rows.length || c.rules.length ? `<h2>${esc(c.name)}</h2>${c.rules.length ? `<ul class="rules">${c.rules.map((r) => ruleRow(c, r)).join("")}</ul>` : ""}${c.rows.map((it) => rowCard(c, it)).join("")}` : "")).join("")}
${total ? "" : `<p class="empty">All clear.</p>`}
<script>
const TOKEN = ${JSON.stringify(token)}
async function post(action, body, el) {
  const msg = el.querySelector(".msg")
  msg.textContent = "…"
  const r = await fetch("/" + action, { method: "POST", headers: { "Content-Type": "application/json", "X-Token": TOKEN }, body: JSON.stringify(body) })
  const d = await r.json().catch(() => ({}))
  if (r.ok) location.reload()
  else msg.textContent = d.error || ("error " + r.status)
}
document.addEventListener("click", (ev) => {
  const b = ev.target.closest("button")
  if (!b) return
  const item = b.closest("[data-entity]")
  const base = { entity: item.dataset.entity }
  if (b.classList.contains("rule")) return post("rule", { ...base, match: item.dataset.match, line: Number(item.dataset.line), btw_type: item.dataset.btw }, item)
  const where = { ...base, file: item.dataset.file, index: Number(item.dataset.index), sig: item.dataset.sig }
  if (b.classList.contains("reject")) return post("reject", where, item)
  const fields = Object.fromEntries([...item.querySelectorAll("input,select")].map((i) => [i.name, i.value]))
  post("approve", { ...where, fields }, item)
})
</script></main></body></html>`
}

const TYPES = { ".pdf": "application/pdf", ".png": "image/png", ".jpg": "image/jpeg", ".jpeg": "image/jpeg", ".txt": "text/plain; charset=utf-8", ".md": "text/plain; charset=utf-8" }

/** Start the review server. Returns { url, close }. */
export function startReview(dir, { port = 0, token = crypto.randomBytes(18).toString("base64url") } = {}) {
  const books = loadBooks(dir)
  const server = http.createServer(async (req, res) => {
    const send = (status, body, type = "application/json") => {
      res.writeHead(status, { "Content-Type": type, "X-Content-Type-Options": "nosniff", "Cache-Control": "no-store", "Referrer-Policy": "no-referrer" })
      res.end(typeof body === "string" || Buffer.isBuffer(body) ? body : JSON.stringify(body))
    }
    try {
      const addr = server.address()
      // Another host name means another site rebound to this address: refuse.
      if (![`127.0.0.1:${addr.port}`, `localhost:${addr.port}`].includes(req.headers.host)) return send(403, { error: "wrong host" })
      const url = new URL(req.url, `http://${req.headers.host}`)
      const cookie = /(?:^|;\s*)fm_review=([\w-]+)/.exec(req.headers.cookie || "")?.[1]
      const fromQuery = url.searchParams.get("t")
      const same = (a) => typeof a === "string" && a.length === token.length && crypto.timingSafeEqual(Buffer.from(a), Buffer.from(token))
      if (req.method === "GET" && url.pathname === "/") {
        if (!same(fromQuery) && !same(cookie)) return send(403, "Open the link that fm agent review printed.", "text/plain; charset=utf-8")
        res.setHeader("Set-Cookie", `fm_review=${token}; HttpOnly; SameSite=Strict; Path=/`)
        return send(200, renderPage(reviewItems(books), token), "text/html; charset=utf-8")
      }
      if (req.method === "GET" && url.pathname === "/doc") {
        if (!same(cookie) && !same(fromQuery)) return send(403, { error: "no token" })
        const company = books.entities.find((d) => path.basename(d) === url.searchParams.get("e"))
        if (!company) return send(404, { error: "unknown company" })
        const docs = fs.realpathSync(path.join(company, "documents"))
        const file = path.resolve(company, url.searchParams.get("p") || "")
        if (!fs.existsSync(file) || !fs.realpathSync(file).startsWith(docs + path.sep)) return send(404, { error: "no such document" })
        return send(200, fs.readFileSync(file), TYPES[path.extname(file).toLowerCase()] || "application/octet-stream")
      }
      if (req.method === "POST" && ["/approve", "/reject", "/rule"].includes(url.pathname)) {
        if (!same(req.headers["x-token"])) return send(403, { error: "no token" })
        // Gather the bytes first and decode once: a character split over two chunks stays whole.
        const chunks = []
        let size = 0
        for await (const chunk of req) {
          size += chunk.length
          if (size > 100000) return send(413, { error: "too large" })
          chunks.push(chunk)
        }
        return send(200, act(books, url.pathname.slice(1), JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}")))
      }
      return send(404, { error: "not found" })
    } catch (err) {
      return send(err.status || 500, { error: err.message })
    }
  })
  return new Promise((resolve) => {
    server.listen(port, "127.0.0.1", () => {
      const url = `http://127.0.0.1:${server.address().port}/?t=${token}`
      resolve({ url, token, close: () => new Promise((r) => server.close(r)) })
    })
  })
}

/** Open a URL in the default browser. */
export function openBrowser(url) {
  const [cmd, args] = process.platform === "win32" ? ["cmd", ["/c", "start", '""', url.replace(/&/g, "^&")]] : process.platform === "darwin" ? ["open", [url]] : ["xdg-open", [url]]
  spawn(cmd, args, { stdio: "ignore", detached: true }).unref()
}
