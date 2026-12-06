// fm afas over real HTTP against a mock AFAS on 127.0.0.1: entries and PDFs go once, a lost or refused upload resumes without a duplicate, and the check ends at 0.
import { test } from "node:test"
import assert from "node:assert/strict"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import http from "node:http"
import crypto from "node:crypto"
import { spawn } from "node:child_process"
import { invoiceIdOf } from "../src/afas.js"

const TOKEN = "<token><version>1</version><data>mock</data></token>"
const IBAN = "NL00QNTO0000000001"
const id = (prefix, n) => `${prefix}_${String(n).padStart(16, "0")}`
const B1 = id("bk", 1)
const B2 = id("bk", 2)
const sha = (buf) => crypto.createHash("sha256").update(buf).digest("hex")

/** A mock AFAS: books FiEntries as AFAS reports them (a creditor line on collective 1600), saves dossier items, and fails on request. */
async function mockAfas() {
  const s = { lines: [], subjects: [], calls: [], fail: () => null, subjectsStatus: 200, entry: 100, sb: 500 }
  const server = http.createServer(async (req, res) => {
    let raw = ""
    for await (const c of req) raw += c
    const url = new URL(req.url, "http://mock")
    const connector = url.pathname.split("/").pop()
    s.calls.push(`${req.method} ${connector}`)
    const send = (status, body) => {
      res.writeHead(status, { "Content-Type": "application/json" })
      res.end(JSON.stringify(body))
    }
    if (req.headers.authorization !== `AfasToken ${Buffer.from(TOKEN).toString("base64")}`) return send(401, {})
    if (req.method === "GET") {
      const skip = Number(url.searchParams.get("skip"))
      const take = Number(url.searchParams.get("take"))
      if (connector === "Profit_Transactions_Allocated") return send(200, { rows: s.lines.slice(skip, skip + take) })
      if (connector === "Profit_Subjects") {
        if (s.subjectsStatus !== 200) return send(s.subjectsStatus, {})
        assert.equal(url.searchParams.get("operatortypes"), "6")
        const want = url.searchParams.get("filtervalues")
        return send(200, { rows: s.subjects.filter((x) => x.Description.includes(want)).map(({ bytes, ...x }) => x).slice(skip, skip + take) })
      }
      return send(404, {})
    }
    const body = JSON.parse(raw)
    const fail = s.fail(connector, body)
    if (fail === "refuse") return send(500, { externalMessage: "Bijlage geweigerd", profitLogReference: "x" })
    let answer
    if (connector === "FiEntries") {
      const par = body.FiEntryPar.Element
      const no = ++s.entry
      for (const { Fields: l } of par.Objects.FiEntries.Element)
        s.lines.push({ UnitId: par.Fields.UnId, Year: par.Fields.Year, Period: par.Fields.Peri, JournalId: par.Fields.JoCo, AccountNo: l.VaAs === "3" ? "1600" : l.AcNr, VaAs: l.VaAs, CreditorId: l.VaAs === "3" ? l.AcNr : null, InvoiceId: l.InId, AmtDebit: l.AmDe, AmtCredit: l.AmCr, VoucherNo: l.BpNr, EntryNo: no, AuNu: par.Fields.AuNu })
      answer = { results: { FiEntryPar: { EnNo: String(no) } } }
    } else if (connector === "KnSubject") {
      const el = body.KnSubject.Element
      const link = el.Objects.KnSubjectLink.Element.Fields
      const file = el.Objects.KnSubjectAttachment.Element.Fields
      const no = ++s.sb
      s.subjects.push({ SubjectId: no, Description: el.Fields.Ds, StId: el.Fields.StId, PiId: link.PiId, CreditorId: link.SfId, FileName: file.FileName, bytes: Buffer.from(file.FileStream, "base64") })
      answer = { results: { KnSubject: { SbId: no } } }
    } else return send(404, {})
    // Saved, then the answer is lost on the way back.
    if (fail === "hangup") return req.socket.destroy()
    send(201, answer)
  })
  await new Promise((r) => server.listen(0, "127.0.0.1", r))
  s.base = `http://127.0.0.1:${server.address().port}/profitrestservices`
  s.close = () => new Promise((r) => server.close(r))
  s.posts = (connector) => s.calls.filter((c) => c === `POST ${connector}`).length
  return s
}

// The mock runs in this process, so fm must run asynchronously.
const fm = (afas, ...args) =>
  new Promise((resolve) => {
    const p = spawn("node", [path.resolve("bin/fm.js"), ...args], { env: { ...process.env, FM_AFAS_ENV: "1", FM_AFAS_TOKEN: TOKEN, FM_AFAS_BASE_URL: afas.base } })
    let stdout = ""
    let stderr = ""
    p.stdout.on("data", (d) => (stdout += d))
    p.stderr.on("data", (d) => (stderr += d))
    p.on("close", (status) => resolve({ status, stdout, stderr }))
  })

const pdf = (name) => Buffer.from(`%PDF-1.4\n% ${name}\n${crypto.randomBytes(64).toString("hex")}\n%%EOF\n`)

/** A company with a paid hosting invoice (B1), an unpaid print invoice (B2), a sale and a private claim, each with its PDF on disk. */
function company() {
  const dir = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "afas-e2e-")), "co")
  fs.mkdirSync(path.join(dir, "documents"), { recursive: true })
  fs.mkdirSync(path.join(dir, "ledger"))
  for (const f of ["cloudco-oct.pdf", "druk-5521.pdf", "sale-14.pdf", "lunch.pdf"]) fs.writeFileSync(path.join(dir, "documents", f), pdf(f))
  const afas = { unit: 3, creditor: "50000", vat: { binnenland21: "5" }, attachments: { subject_type: 7 } }
  fs.writeFileSync(path.join(dir, "entity.json"), JSON.stringify({ name: "E2E B.V.", start: "2026-10-01", accounts: [{ bank: "qonto", iban: IBAN }], ledger: { afas } }, null, 2))
  fs.writeFileSync(path.join(dir, "rules.csv"), "match,direction,btw_type,vat_rate,bank,category,status,note\n")
  const b = (o) => ({ direction: "expense", vat_rate: 21, btw_type: "binnenland", status: "approved", ...o })
  const bookings = [
    b({ id: B1, date: "2026-10-05", counterparty: "Cloudco", description: "Hosting oktober", category: "hosting", invoice_number: "CC-2026-10", total_cents: 12100, vat_cents: 2100, base_cents: 10000, documents: ["documents/cloudco-oct.pdf"] }),
    b({ id: id("bk", 3), date: "2026-10-20", direction: "income", counterparty: "Klant", description: "Website", invoice_number: "2026-014", total_cents: 121000, vat_cents: 21000, base_cents: 100000, documents: ["documents/sale-14.pdf"] }),
    b({ id: B2, date: "2026-11-03", counterparty: "Drukkerij", description: "Visitekaartjes", category: "overig", invoice_number: "D-5521", total_cents: 6050, vat_cents: 1050, base_cents: 5000, documents: ["documents/druk-5521.pdf"] }),
    b({ id: id("bk", 4), date: "2026-11-10", counterparty: "Restaurant", description: "Lunch", category: "overig", total_cents: 2420, vat_cents: 420, base_cents: 2000, paid_by: "Joel", documents: ["documents/lunch.pdf"] }),
  ]
  const bank = [
    { id: id("bank", 1), date: "2026-10-10", account: IBAN, counterparty: "Cloudco", description: "CC-2026-10", amount_cents: -12100, manual_booking_id: B1 },
    { id: id("bank", 2), date: "2026-10-25", account: IBAN, counterparty: "Klant", description: "2026-014", amount_cents: 121000, manual_booking_id: id("bk", 3) },
  ]
  const write = (bs) => fs.writeFileSync(path.join(dir, "ledger/bookings.jsonl"), bs.map((x) => JSON.stringify(x)).join("\n") + "\n")
  write(bookings)
  fs.writeFileSync(path.join(dir, "ledger/bank.jsonl"), bank.map((x) => JSON.stringify(x)).join("\n") + "\n")
  const edit = (fn) => write(fn(fs.readFileSync(path.join(dir, "ledger/bookings.jsonl"), "utf8").trim().split("\n").map((l) => JSON.parse(l))))
  return { dir, edit, log: () => JSON.parse(fs.readFileSync(path.join(dir, "afas/posted.json"), "utf8")) }
}

/** Per creditor invoice, its balance in cents as the mock holds it: 0 means paid. */
const openItems = (afas) => {
  const t = {}
  for (const l of afas.lines.filter((l) => l.VaAs === "3")) t[l.InvoiceId] = (t[l.InvoiceId] || 0) + Math.round(l.AmtDebit * 100) - Math.round(l.AmtCredit * 100)
  return t
}

test("fm afas map, a dry run, --send with PDFs, a second --send that sends nothing, an edit that reverses and re-attaches, and a check at 0", async () => {
  const afas = await mockAfas()
  try {
    const { dir, edit, log } = company()
    // 1. The mapping from AFAS's chart export goes into entity.json, as a person would copy it.
    const chart = path.join(dir, "..", "chart.csv")
    fs.writeFileSync(chart, ["Nummer;Omschrijving", "1100;Bank", "1300;Debiteuren", "1500;Btw af te dragen", "1520;Voorbelasting", "1600;Crediteuren", "1700;Te betalen declaraties", "4010;Rekenkracht en hosting", "4999;Overige kosten", "8000;Omzet"].join("\n"))
    const map = await fm(afas, "afas", "map", dir, chart)
    assert.equal(map.status, 0, map.stderr)
    const proposal = JSON.parse(fs.readFileSync(path.join(dir, "afas/mapping-proposal.json"), "utf8"))
    assert.deepEqual(proposal.open, [])
    const cfg = JSON.parse(fs.readFileSync(path.join(dir, "entity.json"), "utf8"))
    cfg.ledger.afas.accounts = proposal.accounts
    fs.writeFileSync(path.join(dir, "entity.json"), JSON.stringify(cfg, null, 2))

    // 2. A dry run calls nothing.
    const dry = await fm(afas, "afas", "post", dir, "--to", "2026-11")
    assert.equal(dry.status, 0, dry.stderr)
    assert.deepEqual(afas.calls, [])
    assert.match(dry.stdout, /6 to post, 0 reversal/)
    assert.match(dry.stdout, /2 document\(s\) to upload/)
    const preview = JSON.parse(fs.readFileSync(path.join(dir, "afas/preview.json"), "utf8"))
    assert.deepEqual(preview.attachments.items.map((a) => [a.voucher, a.document]), [[B1, "documents/cloudco-oct.pdf"], [B2, "documents/druk-5521.pdf"]])
    assert.ok(!JSON.stringify(preview.attachments).includes("FileStream"), "no file content in the preview")

    // 3. --send: entries, then each creditor invoice's PDF, byte for byte.
    const send = await fm(afas, "afas", "post", dir, "--to", "2026-11", "--send")
    assert.equal(send.status, 0, send.stdout + send.stderr)
    assert.equal(afas.posts("FiEntries"), 6)
    assert.equal(afas.posts("KnSubject"), 2)
    assert.match(send.stdout, /uploaded 2 of 2 document\(s\)/)
    for (const [b, f] of [[B1, "cloudco-oct.pdf"], [B2, "druk-5521.pdf"]]) {
      const sb = afas.subjects.find((x) => x.PiId === invoiceIdOf(b))
      assert.equal(sha(sb.bytes), sha(fs.readFileSync(path.join(dir, "documents", f))))
      assert.deepEqual([sb.StId, sb.CreditorId, sb.FileName], [7, "50000", f])
    }
    assert.ok(afas.lines.every((l) => l.AuNu === false))
    assert.deepEqual(openItems(afas), { [invoiceIdOf(B1)]: 0, [invoiceIdOf(B2)]: -6050 }, "the paid invoice is cleared, the unpaid one open")
    assert.ok(afas.lines.filter((l) => l.VoucherNo === id("bk", 4)).every((l) => l.VaAs === "1"), "a private claim stays in the general ledger")
    assert.equal(log().entries[B1].attachments["documents/cloudco-oct.pdf"].sb_id, afas.subjects[0].SubjectId)

    // 4. Again: nothing goes.
    const before = afas.calls.length
    const again = await fm(afas, "afas", "post", dir, "--to", "2026-11", "--send")
    assert.equal(again.status, 0, again.stderr)
    assert.deepEqual(afas.calls.slice(before).filter((c) => c.startsWith("POST")), [])
    assert.match(again.stdout, /0 to post, 0 reversal\(s\), 6 unchanged/)

    // 5. B1 changes and gets a second PDF: reversal and new version of it and of its payment, both PDFs on the new invoice.
    fs.writeFileSync(path.join(dir, "documents/cloudco-oct-2.pdf"), pdf("second"))
    edit((bs) => bs.map((b) => (b.id === B1 ? { ...b, total_cents: 14520, vat_cents: 2520, base_cents: 12000, documents: [...b.documents, "documents/cloudco-oct-2.pdf"] } : b)))
    const mark = afas.calls.length
    const lastEntry = afas.entry
    const changed = await fm(afas, "afas", "post", dir, "--to", "2026-11", "--send")
    assert.equal(changed.status, 0, changed.stdout + changed.stderr)
    assert.deepEqual(afas.calls.slice(mark).filter((c) => c.startsWith("POST")), ["POST FiEntries", "POST FiEntries", "POST FiEntries", "POST FiEntries", "POST KnSubject", "POST KnSubject"])
    assert.deepEqual([...new Set(afas.lines.filter((l) => l.EntryNo > lastEntry).map((l) => l.VoucherNo))], [`R${B1}`, `R${id("bank", 1)}`, `${B1}~2`, `${id("bank", 1)}~2`])
    const v2 = invoiceIdOf(B1, 2)
    assert.deepEqual(afas.subjects.slice(-2).map((x) => [x.PiId, x.FileName]), [[v2, "cloudco-oct.pdf"], [v2, "cloudco-oct-2.pdf"]])
    assert.equal(afas.subjects.filter((x) => x.PiId === invoiceIdOf(B1)).length, 1, "the old invoice keeps its own dossier item; nothing is removed")
    assert.deepEqual(openItems(afas), { [invoiceIdOf(B1)]: 0, [v2]: 0, [invoiceIdOf(B2)]: -6050 })

    const check = await fm(afas, "afas", "check", dir, "--to", "2026-11")
    assert.equal(check.status, 0, check.stdout + check.stderr)
    assert.match(check.stdout, /0 account\(s\) differ/)
    assert.match(check.stdout, /documents of posted creditor invoices: 3 in AFAS, 0 missing/)
  } finally {
    await afas.close()
  }
})

test("a missing PDF stops --send before any call; --no-attachments posts without; a later --send uploads only the documents", async () => {
  const afas = await mockAfas()
  try {
    const { dir } = company()
    fs.renameSync(path.join(dir, "documents/druk-5521.pdf"), path.join(dir, "..", "away.pdf"))
    const stop = await fm(afas, "afas", "post", dir, "--to", "2026-11", "--send")
    assert.equal(stop.status, 1)
    assert.match(stop.stdout, /documents\/druk-5521\.pdf is missing/)
    assert.match(stop.stderr, /nothing sent: 1 document\(s\) cannot be sent.*--no-attachments/)
    assert.deepEqual(afas.calls.filter((c) => c.startsWith("POST")), [])

    const without = await fm(afas, "afas", "post", dir, "--to", "2026-11", "--send", "--no-attachments")
    assert.equal(without.status, 0, without.stderr)
    assert.match(without.stdout, /--no-attachments: no document goes to AFAS/)
    assert.deepEqual([afas.posts("FiEntries"), afas.posts("KnSubject")], [6, 0])

    fs.renameSync(path.join(dir, "..", "away.pdf"), path.join(dir, "documents/druk-5521.pdf"))
    const missing = await fm(afas, "afas", "check", dir, "--to", "2026-11")
    assert.equal(missing.status, 1)
    assert.match(missing.stdout, /0 in AFAS, 2 missing/)
    const later = await fm(afas, "afas", "post", dir, "--to", "2026-11", "--send")
    assert.equal(later.status, 0, later.stderr)
    assert.deepEqual([afas.posts("FiEntries"), afas.posts("KnSubject")], [6, 2])
  } finally {
    await afas.close()
  }
})

test("a refused upload resumes with only the documents left; a lost answer is settled from AFAS's dossier, never uploaded twice; an unreadable dossier stops", async () => {
  const afas = await mockAfas()
  try {
    const { dir, log } = company()
    afas.fail = (connector, body) => (connector === "KnSubject" && body.KnSubject.Element.Objects.KnSubjectLink.Element.Fields.PiId === invoiceIdOf(B2) ? "refuse" : null)
    const first = await fm(afas, "afas", "post", dir, "--to", "2026-11", "--send")
    assert.equal(first.status, 1)
    assert.match(first.stdout, /stopped at .* documents\/druk-5521\.pdf: AFAS POST KnSubject: HTTP 500 \(Bijlage geweigerd\).*only the documents go/)
    assert.deepEqual([afas.posts("FiEntries"), afas.subjects.length], [6, 1])

    // The next upload is saved, but its answer is lost.
    afas.fail = (connector) => (connector === "KnSubject" ? "hangup" : null)
    const lost = await fm(afas, "afas", "post", dir, "--to", "2026-11", "--send")
    assert.equal(lost.status, 1)
    assert.match(lost.stdout, /whether it saved documents\/druk-5521\.pdf is unknown/)
    assert.equal(afas.posts("FiEntries"), 6, "attach only: no entry again")
    assert.equal(afas.subjects.length, 2)
    assert.equal(log().pending_attachment.document, "documents/druk-5521.pdf")

    afas.fail = () => null
    afas.subjectsStatus = 403
    const blind = await fm(afas, "afas", "post", dir, "--to", "2026-11", "--send")
    assert.equal(blind.status, 1)
    assert.match(blind.stderr, /cannot read the GetConnector Profit_Subjects: ask the AFAS administrator/)
    assert.equal(afas.subjects.length, 2, "no upload without knowing")

    afas.subjectsStatus = 200
    const settled = await fm(afas, "afas", "post", dir, "--to", "2026-11", "--send")
    assert.equal(settled.status, 0, settled.stdout + settled.stderr)
    assert.match(settled.stdout, /the unanswered upload .* AFAS holds it, so it is in the log now/)
    assert.match(settled.stdout, /uploaded 0 of 0 document\(s\)/)
    assert.equal(afas.subjects.length, 2, "never twice")
    assert.equal(log().pending_attachment, null)
    assert.equal(log().entries[B2].attachments["documents/druk-5521.pdf"].sb_id, afas.subjects[1].SubjectId)
    const check = await fm(afas, "afas", "check", dir, "--to", "2026-11")
    assert.equal(check.status, 0, check.stdout)
  } finally {
    await afas.close()
  }
})
