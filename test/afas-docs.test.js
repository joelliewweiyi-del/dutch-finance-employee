// With a creditor, a purchase is an invoice at the creditor whose open item its payment clears, and its PDF goes to that invoice once; the check still counts general-ledger accounts.
import { test } from "node:test"
import assert from "node:assert/strict"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import crypto from "node:crypto"
import { buildJournal } from "../src/ledger.js"
import { invoiceIdOf } from "../src/afas.js"
import { planPostings, sendPlan, readLog, vouchersInAfas, settlePending } from "../src/afas-post.js"
import { preflightAttachments, subjectPayload, settlePendingAttachment, subjectsWith, DEFAULT_MAX_BYTES } from "../src/afas-docs.js"
import { compareWithAfas } from "../src/afas-check.js"
import { afasClient } from "../src/afas-client.js"

const IBAN = "NL00QNTO0000000001"
const AFAS = { unit: 3, creditor: "50000", vat: { binnenland21: "5", geen: "0" }, attachments: { subject_type: 7 } }
const entity = (bookings, bank = []) => ({ config: { name: "V", start: "2026-07-01", accounts: [{ bank: "qonto", iban: IBAN }] }, rules: [], bookings, bank })
const bk = (o) => ({ id: o.id, date: "2026-08-10", direction: "expense", counterparty: "Shop", total_cents: 12100, vat_cents: 2100, base_cents: 10000, vat_rate: 21, btw_type: "binnenland", status: "approved", invoice_number: "F-1", documents: [], ...o })
const paid = (o) => ({ account: IBAN, counterparty: "Shop", description: "", match_status: "matched", ...o })
const tmpLog = () => path.join(fs.mkdtempSync(path.join(os.tmpdir(), "afas-docs-")), "posted.json")
const linesOf = (it) => it.body.FiEntryPar.Element.Objects.FiEntries.Element.map((l) => l.Fields)

// A fake AFAS that books like AFAS: a creditor line (VaAs 3) lands on the collective account 1600, and keeps its invoice number.
function fakeAfas() {
  const booked = []
  let n = 100
  return {
    booked,
    async post(connector, body) {
      const par = body.FiEntryPar.Element
      const no = ++n
      for (const { Fields: l } of par.Objects.FiEntries.Element) booked.push({ Year: par.Fields.Year, Period: par.Fields.Peri, JournalId: par.Fields.JoCo, AccountNo: l.VaAs === "3" ? "1600" : l.AcNr, VaAs: l.VaAs, InId: l.InId, AmtDebit: l.AmDe, AmtCredit: l.AmCr, VoucherNo: l.BpNr, EntryNo: no })
      return { results: { FiEntryPar: { EnNo: String(no) } } }
    },
    async rows() {
      return booked
    },
  }
}

async function postThrough(e, to, afas, file, client) {
  const log = readLog(file)
  const held = await vouchersInAfas(client, afas.unit)
  settlePending(log, held)
  const plan = planPostings(buildJournal(e, { to: `${to}-28` }), afas, log, { to })
  return { plan, r: await sendPlan(plan, { client, file, log, unit: afas.unit, held }) }
}

/** Per creditor invoice, its balance in cents: a paid invoice is 0. */
const openItems = (booked) => {
  const t = {}
  for (const b of booked.filter((b) => b.VaAs === "3")) t[b.InId] = (t[b.InId] || 0) + Math.round(b.AmtDebit * 100) - Math.round(b.AmtCredit * 100)
  return t
}

// Every field against AFAS's own schemas (vendored; see each fixture's "source").
const FI = JSON.parse(fs.readFileSync(path.resolve("test/fixtures/afas-fientries-fields.json"), "utf8"))
const KN = JSON.parse(fs.readFileSync(path.resolve("test/fixtures/afas-knsubject-fields.json"), "utf8"))
function validate(fields, part, { assigned = [] } = {}) {
  const problems = []
  for (const r of part.required || []) if (!(r in fields) && !assigned.includes(r)) problems.push(`${r} missing`)
  const is = { integer: Number.isInteger, number: (v) => typeof v === "number", boolean: (v) => typeof v === "boolean", string: (v) => typeof v === "string" }
  for (const [k, v] of Object.entries(fields)) {
    const def = part.properties[k]
    if (!def) problems.push(`${k} is not a field`)
    else if (!is[def.type](v)) problems.push(`${k} should be ${def.type}`)
    else if (def.maxLength && String(v).length > def.maxLength) problems.push(`${k} longer than ${def.maxLength}`)
    else if (def.enum && !def.enum.includes(v)) problems.push(`${k} not one of ${def.enum}`)
  }
  return problems
}

test("every FiEntries field (VaAs 3, InId, AuNu) and every KnSubject field fits AFAS's own schema; the tag always ends the description", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "afas-schema-"))
  fs.mkdirSync(path.join(dir, "documents"))
  fs.writeFileSync(path.join(dir, "documents/f1.pdf"), "%PDF-1.4 f1")
  const long = "x".repeat(400)
  const e = entity([bk({ id: "b1", counterparty: long, documents: ["documents/f1.pdf"] })], [paid({ id: "l1", date: "2026-08-20", amount_cents: -12100, booking_id: "b1" })])
  const j = buildJournal(e, { to: "2026-08-31" })
  const plan = planPostings(j, { ...AFAS, attachments: { subject_type: 7, bc_id: "ORG-1" } }, readLog(tmpLog()), { to: "2026-08" })
  assert.deepEqual(plan.problems, [])
  for (const i of plan.items) {
    assert.deepEqual(validate(i.body.FiEntryPar.Element.Fields, FI.header), [])
    assert.equal(i.body.FiEntryPar.Element.Fields.AuNu, false, "AFAS must never number a creditor invoice itself")
    for (const l of linesOf(i)) assert.deepEqual(validate(l, FI.line), [], JSON.stringify(l))
  }
  const docs = preflightAttachments(j, AFAS, readLog(tmpLog()), { to: "2026-08", dir, plan })
  assert.equal(docs.items.length, 1)
  const afas = { ...AFAS, attachments: { subject_type: 7, bc_id: "ORG-1" } }
  const s = subjectPayload(docs.items[0], afas).KnSubject.Element
  // SbId is AFAS's key: it numbers a new dossier item itself, so an insert leaves it out (to confirm on the test environment).
  assert.deepEqual(validate(s.Fields, KN.subject, { assigned: ["SbId"] }), [])
  assert.deepEqual(validate(s.Objects.KnSubjectLink.Element.Fields, KN.link, { assigned: ["SbId"] }), [])
  assert.deepEqual(validate(s.Objects.KnSubjectAttachment.Element.Fields, KN.attachment), [])
  assert.deepEqual(s.Objects.KnSubjectLink.Element.Fields, { DoCRM: true, SfTp: "11", SfId: "50000", BcId: "ORG-1", PiUn: 3, PiTp: 1, PiId: invoiceIdOf("b1") })
  assert.equal(s.Fields.StId, 7)
  assert.equal(s.Fields.Ds.length, 255)
  assert.ok(s.Fields.Ds.endsWith(` [b1:${docs.items[0].sha256.slice(0, 8)}]`), "the tag survives a long description")
  assert.equal(Buffer.from(s.Objects.KnSubjectAttachment.Element.Fields.FileStream, "base64").toString(), "%PDF-1.4 f1")
  fs.writeFileSync(path.join(dir, "documents/f1.pdf"), "%PDF-1.4 changed")
  assert.throws(() => subjectPayload(docs.items[0], afas), /changed after the check before sending/)
})

test("a purchase is an invoice at the creditor and its payment clears it to 0; an unpaid one stays open; a private claim stays on 1700 in the general ledger", async () => {
  const file = tmpLog()
  const afas = fakeAfas()
  const e = entity(
    [bk({ id: "b1" }), bk({ id: "b2", date: "2026-08-12", total_cents: 6050, vat_cents: 1050, base_cents: 5000, invoice_number: "" }), bk({ id: "b3", date: "2026-08-14", paid_by: "Joel" })],
    // Paid before the invoice's date, in the same month: the invoice still goes first.
    [paid({ id: "l1", date: "2026-08-08", amount_cents: -12100, booking_id: "b1" })],
  )
  const { plan } = await postThrough(e, "2026-08", AFAS, file, afas)
  assert.deepEqual(plan.items.map((i) => i.voucher), ["b1", "b2", "b3", "l1"], "purchases before the payment that settles one")
  const [b1, , b3, l1] = plan.items.map(linesOf)
  assert.deepEqual(b1.map((l) => [l.VaAs, l.AcNr, l.InId]), [["1", "4999", invoiceIdOf("b1")], ["1", "1520", invoiceIdOf("b1")], ["3", "50000", invoiceIdOf("b1")]])
  assert.match(b1[0].Ds, /\(factuur F-1\)$/, "the supplier's number moves to the text, as InId is ours")
  assert.deepEqual(l1.map((l) => [l.VaAs, l.AcNr, l.InId]), [["1", "1100", undefined], ["3", "50000", invoiceIdOf("b1")]])
  assert.deepEqual(b3.map((l) => [l.VaAs, l.AcNr]), [["1", "4999"], ["1", "1520"], ["1", "1700"]])
  assert.equal(b3[0].InId, "F-1", "a claim keeps the supplier's number in InId, as before")
  assert.deepEqual(openItems(afas.booked), { [invoiceIdOf("b1")]: 0, [invoiceIdOf("b2")]: -6050 })
  assert.equal(readLog(file).entries.b1.invoice_id, invoiceIdOf("b1"))
  assert.deepEqual(compareWithAfas(buildJournal(e, { to: "2026-08-31" }), AFAS, afas.booked, { to: "2026-08", log: readLog(file) }).differences, [], "AFAS's collective 1600 against the ledger's 1600, never the creditor number")
})

test("a changed purchase: its reversal and its payment's reversal net the old invoice to 0; the new version and the payment again net the new one to 0", async () => {
  const file = tmpLog()
  const afas = fakeAfas()
  const bank = [paid({ id: "l1", date: "2026-08-20", amount_cents: -12100, booking_id: "b1" })]
  await postThrough(entity([bk({ id: "b1" })], bank), "2026-08", AFAS, file, afas)
  const changed = entity([bk({ id: "b1", total_cents: 14520, vat_cents: 2520, base_cents: 12000 })], bank)
  const { plan, r } = await postThrough(changed, "2026-08", AFAS, file, afas)
  assert.equal(r.failed, null)
  const v1 = invoiceIdOf("b1")
  const v2 = invoiceIdOf("b1", 2)
  const creditorInId = (i) => linesOf(i).find((l) => l.VaAs === "3").InId
  assert.deepEqual(plan.items.map((i) => [i.voucher, creditorInId(i)]), [["Rb1", v1], ["Rl1", v1], ["b1~2", v2], ["l1~2", v2]])
  assert.ok(linesOf(plan.items[0]).every((l) => l.InId === v1), "the reversal carries the reversed version's number on every line")
  assert.deepEqual(openItems(afas.booked), { [v1]: 0, [v2]: 0 })
  assert.equal(readLog(file).entries.l1.voucher, "l1~2")
  assert.deepEqual(compareWithAfas(buildJournal(changed, { to: "2026-08-31" }), AFAS, afas.booked, { to: "2026-08", log: readLog(file) }).differences, [])
  const again = await postThrough(changed, "2026-08", AFAS, file, afas)
  assert.deepEqual([again.plan.items.length, again.plan.unchanged], [0, 2])
})

test("invoice numbers: B + 8 hex, a version mark from 2, never over 12 characters, never shared by two entries; without a creditor nothing changes", () => {
  assert.match(invoiceIdOf("b1"), /^B[0-9a-f]{8}$/)
  assert.equal(invoiceIdOf("b1", 2), `${invoiceIdOf("b1")}v2`)
  assert.equal(invoiceIdOf("b1", 99).length, 12)
  assert.throws(() => invoiceIdOf("b1", 100), /longer than 12 characters/)
  const j = buildJournal(entity([bk({ id: "b1" })]), { to: "2026-08-31" })
  const taken = { unit: null, entries: {}, versions: {}, history: [{ id: "other", kind: "new", voucher: "other", invoice_id: invoiceIdOf("b1") }] }
  assert.throws(() => planPostings(j, AFAS, taken, { to: "2026-08" }), /entries other and b1 get the same AFAS invoice number/)
  const gl = planPostings(j, { unit: 3, vat: AFAS.vat }, readLog(tmpLog()), { to: "2026-08" }).items[0]
  assert.deepEqual(linesOf(gl).map((l) => [l.VaAs, l.AcNr, l.InId]), [["1", "4999", "F-1"], ["1", "1520", "F-1"], ["1", "1600", "F-1"]])
  assert.equal(gl.body.FiEntryPar.Element.Fields.AuNu, undefined)
})

test("wrong creditor or attachment settings stop the plan with the fix", () => {
  const j = buildJournal(entity([bk({ id: "b1" })]), { to: "2026-08-31" })
  const plan = (afas) => planPostings(j, { unit: 3, vat: AFAS.vat, ...afas }, readLog(tmpLog()), { to: "2026-08" })
  assert.throws(() => plan({ attachments: { subject_type: 7 } }), /attachments" needs "ledger\.afas\.creditor"/)
  assert.throws(() => plan({ creditor: "50000", attachments: {} }), /subject_type" must be the number of the AFAS dossier item type \(StId\).*Ask the AFAS administrator/)
  assert.throws(() => plan({ creditor: "50000", attachments: { subject_type: "7" } }), /subject_type/)
  assert.throws(() => plan({ creditor: 50000 }), /creditor" must be the AFAS creditor number as text/)
  assert.throws(() => plan({ creditor: "x".repeat(17) }), /at most 16 characters/)
})

test("the check before sending finds a missing, empty, too large or outside file, skips what AFAS has for this invoice, and warns of an invoice without a document", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "afas-pre-"))
  const dir = path.join(root, "co")
  fs.mkdirSync(path.join(dir, "documents"), { recursive: true })
  fs.writeFileSync(path.join(root, "outside.pdf"), "%PDF secret")
  fs.writeFileSync(path.join(dir, "documents/empty.pdf"), "")
  fs.writeFileSync(path.join(dir, "documents/big.pdf"), "%PDF".padEnd(2000, "x"))
  fs.writeFileSync(path.join(dir, "documents/ok.pdf"), "%PDF ok")
  fs.symlinkSync(path.join(root, "outside.pdf"), path.join(dir, "documents/link.pdf"))
  const e = entity([
    bk({ id: "b1", documents: ["documents/gone.pdf", "documents/empty.pdf", "documents/big.pdf", "../outside.pdf", "documents/link.pdf"] }),
    bk({ id: "b2", documents: ["documents/ok.pdf"] }),
    bk({ id: "b3", documents: ["taxhacker:42"] }),
    bk({ id: "b4", documents: ["documents/ok.pdf"], paid_by: "Joel" }),
  ])
  const afas = { ...AFAS, attachments: { subject_type: 7, max_bytes: 1000 } }
  const j = buildJournal(e, { to: "2026-08-31" })
  const plan = planPostings(j, afas, readLog(tmpLog()), { to: "2026-08" })
  const pre = preflightAttachments(j, afas, readLog(tmpLog()), { to: "2026-08", dir, plan })
  assert.deepEqual(pre.problems.map((p) => p.replace(/\. Restore.*$/, "")), ["b1: documents/gone.pdf is missing", "b1: documents/empty.pdf is empty", "b1: documents/big.pdf is 2000 bytes, above the limit of 1000 (ledger.afas.attachments.max_bytes)", "b1: ../outside.pdf is outside the company folder", "b1: documents/link.pdf links to a file outside the company folder"])
  assert.ok(pre.problems.every((p) => /pass --no-attachments to post without PDFs/.test(p)))
  assert.deepEqual(pre.items.map((a) => [a.id, a.document, a.invoice_id, a.bytes]), [["b2", "documents/ok.pdf", invoiceIdOf("b2"), 7]], "a claim (b4) is no creditor invoice")
  assert.match(pre.withoutDocuments[0], /^b3 .*only taxhacker:42, outside the folder/)
  assert.equal(DEFAULT_MAX_BYTES, 10 * 1024 * 1024)

  // Logged for this invoice with these bytes: nothing to do. Other bytes, or another invoice number: again.
  const sha = crypto.createHash("sha256").update("%PDF ok").digest("hex")
  const log = { unit: 3, entries: { b2: { voucher: "b2", invoice_id: invoiceIdOf("b2"), attachments: { "documents/ok.pdf": { sha256: sha, invoice_id: invoiceIdOf("b2") } } } }, history: [] }
  const empty = { items: [], waiting: null }
  assert.deepEqual(preflightAttachments(j, afas, log, { to: "2026-08", dir, plan: empty }).items, [])
  log.entries.b2.attachments["documents/ok.pdf"].sha256 = "0".repeat(64)
  assert.equal(preflightAttachments(j, afas, log, { to: "2026-08", dir, plan: empty }).items.length, 1)
  assert.equal(preflightAttachments(j, afas, log, { to: "2026-08", dir, plan: { items: [], waiting: { from: "2026-08" } } }).items.length, 0, "a waiting month gets no documents")
})

test("a lost upload is settled from AFAS's dossier by its tag; a dossier AFAS will not show stops with the fix instead of uploading twice", async () => {
  const pending = { id: "b1", voucher: "b1", invoice_id: invoiceIdOf("b1"), document: "documents/f.pdf", sha256: "a".repeat(64), tag: "[b1:aaaaaaaa]" }
  const log = { entries: { b1: { voucher: "b1", invoice_id: invoiceIdOf("b1") } }, history: [], pending_attachment: pending }
  assert.deepEqual(settlePendingAttachment(log, [{ SubjectId: 9, Description: "Shop [b1:aaaaaaaa]" }], () => "T"), { document: "documents/f.pdf", voucher: "b1", tag: "[b1:aaaaaaaa]", saved: true })
  assert.deepEqual(log.entries.b1.attachments["documents/f.pdf"], { sha256: "a".repeat(64), invoice_id: invoiceIdOf("b1"), sb_id: 9, uploaded_at: "T" })
  assert.equal(log.pending_attachment, null)
  assert.equal(log.history.at(-1).kind, "attachment")
  const notThere = { entries: { b1: { invoice_id: invoiceIdOf("b1") } }, history: [], pending_attachment: pending }
  assert.equal(settlePendingAttachment(notThere, [{ SubjectId: 3, Description: "Shop [b1:bbbbbbbb]" }]).saved, false)
  assert.equal(notThere.entries.b1.attachments, undefined, "not saved: planned again")

  const calls = []
  const client = afasClient({ env: "1", token: "t", baseUrl: "http://127.0.0.1:9", fetchImpl: async (url) => (calls.push(url), { ok: false, status: 403, json: async () => ({}) }) })
  await assert.rejects(subjectsWith(client, "[b1:aaaaaaaa]"), /cannot read the GetConnector Profit_Subjects: ask the AFAS administrator.*no document goes to AFAS twice/)
  assert.match(calls[0], /Profit_Subjects\?filterfieldids=Description&filtervalues=b1%3Aaaaaaaaa&operatortypes=6/, "contains, without the brackets a SQL LIKE would read as a class")
})

test("FM_AFAS_BASE_URL only points at this computer, so the token never goes elsewhere", async () => {
  for (const bad of ["https://evil.example.com", "http://127.0.0.1.evil.com", "ftp://localhost/", "not a url"]) assert.throws(() => afasClient({ env: "1", token: "t", baseUrl: bad }), /FM_AFAS_BASE_URL/, bad)
  const calls = []
  const c = afasClient({ env: "1", token: "t", baseUrl: "http://[::1]:8080/", fetchImpl: async (url) => (calls.push(url), { ok: true, json: async () => ({}) }) })
  await c.post("FiEntries", {})
  assert.equal(calls[0], "http://[::1]:8080/connectors/FiEntries")
  assert.doesNotThrow(() => afasClient({ env: "1", token: "t", baseUrl: "http://localhost:1" }))
})

test("the check reports which posted creditor invoices have their documents in AFAS", async () => {
  const file = tmpLog()
  const afas = fakeAfas()
  const e = entity([bk({ id: "b1", documents: ["documents/a.pdf", "documents/b.pdf"] }), bk({ id: "b2", date: "2026-08-12" })])
  await postThrough(e, "2026-08", AFAS, file, afas)
  const log = readLog(file)
  log.entries.b1.attachments = { "documents/a.pdf": { invoice_id: invoiceIdOf("b1") } }
  const r = compareWithAfas(buildJournal(e, { to: "2026-08-31" }), AFAS, afas.booked, { to: "2026-08", log })
  assert.deepEqual(r.differences, [])
  assert.deepEqual(r.attachments, { attached: 1, missing: [{ id: "b1", voucher: "b1", document: "documents/b.pdf" }], withoutDocuments: ["b2"] })
  assert.equal(compareWithAfas(buildJournal(e, { to: "2026-08-31" }), { unit: 3, vat: AFAS.vat }, [], { to: "2026-08" }).attachments, null)
})

test("a payment dated in the month before its purchase is not sent before that purchase", () => {
  const e = entity([bk({ id: "b1", date: "2026-09-05" })], [paid({ id: "l1", date: "2026-08-28", amount_cents: -12100, booking_id: "b1" })])
  const plan = planPostings(buildJournal(e, { to: "2026-09-30" }), AFAS, readLog(tmpLog()), { to: "2026-09" })
  assert.deepEqual(plan.items.map((i) => i.voucher).sort(), ["b1", "l1"], "nothing waits")
  const posted = new Set()
  for (const i of plan.items) {
    if (i.journal !== "bank") {
      if (i.kind === "new" && i.invoice_id) posted.add(i.invoice_id)
      continue
    }
    for (const l of linesOf(i).filter((l) => l.VaAs === "3"))
      assert.ok(posted.has(l.InId), `${i.voucher} names invoice ${l.InId} before its purchase is posted; order: ${plan.items.map((x) => x.voucher).join(", ")}`)
  }
})

test("a payment never names the InId of a purchase that waits on an untyped month", () => {
  const e = entity([bk({ id: "b1", date: "2026-09-05", btw_type: null })], [paid({ id: "l1", date: "2026-08-28", amount_cents: -12100, booking_id: "b1" })])
  const plan = planPostings(buildJournal(e, { to: "2026-09-30" }), AFAS, readLog(tmpLog()), { to: "2026-09" })
  assert.equal(plan.waiting?.from, "2026-09")
  assert.ok(!plan.items.some((i) => i.id === "b1"), "the untyped purchase waits")
  const named = plan.items.flatMap(linesOf).filter((l) => l.VaAs === "3").map((l) => l.InId)
  assert.ok(!named.includes(invoiceIdOf("b1")), `a going payment names the waiting invoice ${invoiceIdOf("b1")}`)
})

test("a closed-period purchase whose change waits gets no document on the invoice it is about to reverse", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "afas-closed-"))
  fs.mkdirSync(path.join(dir, "documents"))
  fs.writeFileSync(path.join(dir, "documents/f.pdf"), "%PDF f")
  const file = tmpLog()
  const client = { async post() { return { results: { FiEntryPar: { EnNo: "1" } } } } }
  const log = readLog(file)
  const first = planPostings(buildJournal(entity([bk({ id: "b1" })]), { to: "2026-08-31" }), AFAS, log, { to: "2026-08" })
  assert.equal((await sendPlan(first, { client, file, log, unit: 3, held: new Set() })).failed, null)
  assert.equal(log.entries.b1.invoice_id, invoiceIdOf("b1"))
  // AFAS closes through September; b1 loses its BTW type and gets its PDF: its reversal and v2 go on 1 October, and wait.
  const afas = { ...AFAS, closed_through: "2026-09" }
  const j = buildJournal(entity([bk({ id: "b1", btw_type: null, documents: ["documents/f.pdf"] })]), { to: "2026-10-31" })
  const plan = planPostings(j, afas, log, { to: "2026-10" })
  assert.equal(plan.waiting?.from, "2026-10")
  assert.deepEqual(plan.items, [])
  const pre = preflightAttachments(j, afas, log, { to: "2026-10", dir, plan })
  assert.deepEqual(pre.items.map((a) => [a.voucher, a.invoice_id]), [], "the document waits with the change it belongs to")
})

test("two identical files: a lost upload of the second is not settled by the first one's dossier item", () => {
  const inv = invoiceIdOf("b1")
  const sha = "a".repeat(64)
  const tag = "[b1:aaaaaaaa]"
  const log = {
    entries: { b1: { voucher: "b1", invoice_id: inv, attachments: { "documents/a.pdf": { sha256: sha, invoice_id: inv, sb_id: 9 } } } },
    history: [],
    pending_attachment: { id: "b1", voucher: "b1", invoice_id: inv, document: "documents/copy.pdf", sha256: sha, tag },
  }
  // AFAS holds only a.pdf's item (SbId 9); copy.pdf's upload never arrived.
  const r = settlePendingAttachment(log, [{ SubjectId: 9, Description: `Shop ${tag}` }])
  assert.equal(r.saved, false, "SbId 9 is already logged for documents/a.pdf")
  assert.equal(log.entries.b1.attachments["documents/copy.pdf"], undefined)
})

test("without a creditor the plan keeps its old order: by month, reversals first, then by date", () => {
  const e = entity([bk({ id: "b1" })], [paid({ id: "l1", date: "2026-08-08", amount_cents: -12100, booking_id: "b1" })])
  const plan = planPostings(buildJournal(e, { to: "2026-08-31" }), { unit: 3, vat: AFAS.vat }, readLog(tmpLog()), { to: "2026-08" })
  assert.deepEqual(plan.items.map((i) => i.voucher), ["l1", "b1"])
})

test("FM_AFAS_BASE_URL: user-info, fragment and mapped-address tricks never send the token off this computer", async () => {
  for (const bad of ["http://127.0.0.1@evil.example", "http://localhost:80@evil.example/", "http://evil.example#@127.0.0.1", "http://evil.example\\@127.0.0.1", "http://[::ffff:7f00:1]/", "http://localhost.evil.example", "file:///tmp/x"]) {
    let called = false
    assert.throws(() => afasClient({ env: "1", token: "t", baseUrl: bad, fetchImpl: async () => ((called = true), { ok: true, json: async () => ({}) }) }), /FM_AFAS_BASE_URL/, bad)
    assert.equal(called, false, bad)
  }
  const hosts = []
  const c = afasClient({ env: "1", token: "t", baseUrl: "http://127.0.0.1:9/x?y=1#z", fetchImpl: async (url) => (hosts.push(new URL(url).hostname), { ok: true, json: async () => ({ rows: [] }) }) })
  await c.post("FiEntries", {})
  await c.rows("Profit_Subjects", { Description: "b1:aa" }, { operators: { Description: 6 } })
  assert.deepEqual([...new Set(hosts)], ["127.0.0.1"])
})

test("a dossier AFAS will not show (401, 404, or no answer) stops the settle instead of uploading again", async () => {
  for (const [status, fix] of [[401, /cannot read the GetConnector Profit_Subjects/], [404, /cannot read the GetConnector Profit_Subjects/], [502, /run again when AFAS answers/]]) {
    const client = afasClient({ env: "1", token: "t", baseUrl: "http://127.0.0.1:9", fetchImpl: async () => ({ ok: false, status, json: async () => ({}) }) })
    await assert.rejects(subjectsWith(client, "[b1:aaaaaaaa]"), (err) => fix.test(err.message) && /no document goes to AFAS twice/.test(err.message), String(status))
  }
  const down = afasClient({ env: "1", token: "t", baseUrl: "http://127.0.0.1:9", fetchImpl: async () => { throw new TypeError("fetch failed") } })
  await assert.rejects(subjectsWith(down, "[b1:aaaaaaaa]"), /run again when AFAS answers.*no document goes to AFAS twice/)
})
