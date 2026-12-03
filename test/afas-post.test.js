// AFAS must hold each entry once: a changed entry goes as a reversal plus the new version, a lost answer never posts twice, and the check counts AFAS against the ledger.
import { test } from "node:test"
import assert from "node:assert/strict"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { spawnSync } from "node:child_process"
import { buildJournal, trialBalance } from "../src/ledger.js"
import { planPostings, sendPlan, readLog, vouchersInAfas, settlePending, looksOurs } from "../src/afas-post.js"
import { compareWithAfas } from "../src/afas-check.js"
import { afasClient } from "../src/afas-client.js"
import { parseChart, proposeMapping } from "../src/afas-map.js"

const IBAN = "NL00QNTO0000000001"
const AFAS = { unit: 3, vat: { binnenland21: "5", geen: "0" } }
const entity = (bookings, bank = []) => ({ config: { name: "V", start: "2026-07-01", accounts: [{ bank: "qonto", iban: IBAN }] }, rules: [], bookings, bank })
const bk = (o) => ({ id: o.id, date: "2026-08-10", direction: "expense", counterparty: "Shop", total_cents: 12100, vat_cents: 2100, base_cents: 10000, vat_rate: 21, btw_type: "binnenland", status: "approved", documents: ["documents/x.pdf"], ...o })
const pay = (o) => ({ account: IBAN, counterparty: "X", description: "", match_status: "missing", ...o })
const tmpLog = () => path.join(fs.mkdtempSync(path.join(os.tmpdir(), "afas-log-")), "posted.json")
const voucher = (body) => body.FiEntryPar.Element.Objects.FiEntries.Element[0].Fields.BpNr

// A fake AFAS that books what it gets and numbers each entry; `refuse` answers an HTTP error, `lose` books and then loses the answer.
function fakeAfas({ refuse = () => false, lose = () => false } = {}) {
  const booked = []
  let n = 100
  return {
    booked,
    async post(connector, body) {
      if (refuse(body)) throw Object.assign(new Error("AFAS POST FiEntries: HTTP 500 (Periode is afgesloten)"), { refused: true })
      const par = body.FiEntryPar.Element
      const no = ++n
      for (const l of par.Objects.FiEntries.Element) booked.push({ UnitId: par.Fields.UnId, Year: par.Fields.Year, Period: par.Fields.Peri, JournalId: par.Fields.JoCo, AccountNo: l.Fields.AcNr, AmtDebit: l.Fields.AmDe, AmtCredit: l.Fields.AmCr, VoucherNo: l.Fields.BpNr, EntryNo: no })
      if (lose(body)) throw new Error("fetch failed: socket hang up")
      return { results: { FiEntryPar: { UnId: String(par.Fields.UnId), EnNo: String(no) } } }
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

const afasNet = (booked) => {
  const t = {}
  for (const b of booked) t[b.AccountNo] = (t[b.AccountNo] || 0) + Math.round(b.AmtDebit * 100) - Math.round(b.AmtCredit * 100)
  return Object.fromEntries(Object.entries(t).filter(([, v]) => v))
}
const ledgerNet = (e, to) => {
  const t = trialBalance(buildJournal(e, { to }).entries.filter((x) => !x.kind), { to })
  return Object.fromEntries(Object.entries(t).map(([a, v]) => [a, v.debit - v.credit]).filter(([, v]) => v))
}

test("posting twice sends nothing new; a changed entry goes as a reversal and a new version; AFAS's totals equal the ledger's own", async () => {
  const file = tmpLog()
  const afas = fakeAfas()
  const bookings = [bk({ id: "b1" }), bk({ id: "b2", date: "2026-08-12" })]
  const bank = [pay({ id: "l1", date: "2026-08-20", amount_cents: -5000, counterparty: "UNKNOWN" })]
  const first = await postThrough(entity(bookings, bank), "2026-08", AFAS, file, afas)
  assert.deepEqual(first.plan.items.map((i) => `${i.kind} ${i.voucher}`), ["new b1", "new b2", "new l1"])
  assert.equal(readLog(file).entries.b1.afas_entry, "101")
  assert.equal(readLog(file).unit, 3, "the log knows its administration after a real send")
  const again = await postThrough(entity(bookings, bank), "2026-08", AFAS, file, afas)
  assert.deepEqual([again.plan.items.length, again.plan.unchanged], [0, 3])

  // The bank line's invoice arrives: the payment leaves Vraagposten, so its entry changes.
  const invoice = bk({ id: "b3", date: "2026-08-19", total_cents: 5000, vat_cents: 0, base_cents: 5000, btw_type: "geen", vat_rate: null, counterparty: "UNKNOWN" })
  const later = entity([...bookings, invoice], [{ ...bank[0], match_status: "matched", booking_id: "b3" }])
  const second = await postThrough(later, "2026-08", AFAS, file, afas)
  assert.deepEqual(second.plan.items.map((i) => `${i.kind} ${i.voucher}`), ["reversal Rl1", "new b3", "new l1~2"])
  assert.ok(second.plan.items[0].lines.every((l) => /^Correctie: /.test(l.Ds)))
  assert.deepEqual(afasNet(afas.booked), ledgerNet(later, "2026-08-28"), "AFAS holds the ledger, counted from AFAS's lines")
  assert.equal(afasNet(afas.booked)["1900"], undefined, "Vraagposten back to zero")
})

test("an answer lost after AFAS booked is settled from AFAS on the next run, never posted twice; one AFAS never booked is planned again", async () => {
  const file = tmpLog()
  const e = entity([bk({ id: "b1" }), bk({ id: "b2", date: "2026-08-11" })])
  const shaky = fakeAfas({ lose: (body) => voucher(body) === "b1" })
  const r = await postThrough(e, "2026-08", AFAS, file, shaky)
  assert.equal(r.r.failed.unknown, true)
  assert.match(r.r.failed.error, /whether it booked voucher b1 is unknown/)
  assert.equal(readLog(file).pending.voucher, "b1")
  const calls = []
  const watching = { rows: shaky.rows, post: async (c, body) => (calls.push(voucher(body)), shaky.post(c, body)) }
  await postThrough(e, "2026-08", AFAS, file, watching)
  assert.deepEqual(calls, ["b2"], "b1 is in AFAS: settled, not sent again")
  assert.equal(readLog(file).pending, null)
  assert.ok(readLog(file).entries.b1)
  assert.deepEqual(afasNet(shaky.booked), ledgerNet(e, "2026-08-28"))

  const file2 = tmpLog()
  const down = { rows: async () => [], post: async () => Promise.reject(new Error("fetch failed: ETIMEDOUT")) }
  await postThrough(entity([bk({ id: "b9" })]), "2026-08", AFAS, file2, down)
  const log2 = readLog(file2)
  assert.deepEqual(settlePending(log2, new Set()), { voucher: "b9", booked: false })
  assert.equal(log2.entries.b9, undefined)
})

test("a refusal half way leaves the log equal to AFAS; a reversal that went through is not repeated, and versions are never reused", async () => {
  const file = tmpLog()
  const afas = fakeAfas()
  await postThrough(entity([bk({ id: "b1" })]), "2026-08", AFAS, file, afas)
  // b1 changes; AFAS takes the reversal and refuses the new version.
  const changed = entity([bk({ id: "b1", total_cents: 24200, vat_cents: 4200, base_cents: 20000 })])
  const picky = { rows: afas.rows, post: async (c, body) => (voucher(body) === "b1~2" ? Promise.reject(Object.assign(new Error("HTTP 500 (Grootboekrekening bestaat niet)"), { refused: true })) : afas.post(c, body)) }
  const r = await postThrough(changed, "2026-08", AFAS, file, picky)
  assert.deepEqual(r.r.sent.map((s) => s.voucher), ["Rb1"])
  assert.equal(r.r.failed.unknown, false)
  assert.equal(readLog(file).pending, null)
  const next = await postThrough(changed, "2026-08", AFAS, file, afas)
  assert.deepEqual(next.plan.items.map((i) => `${i.kind} ${i.voucher}`), ["new b1~2"], "no second reversal; version 2 again, never b1 itself")
  assert.deepEqual(afasNet(afas.booked), ledgerNet(changed, "2026-08-28"))
})

test("a log that is missing while AFAS holds the vouchers stops the send; an entry that leaves the ledger is reversed only in the months planned", async () => {
  const file = tmpLog()
  const afas = fakeAfas()
  await postThrough(entity([bk({ id: "b1" }), bk({ id: "b2", date: "2026-09-02" })]), "2026-09", AFAS, file, afas)
  await assert.rejects(postThrough(entity([bk({ id: "b1" })]), "2026-08", AFAS, tmpLog(), afas), /AFAS already holds voucher\(s\) b1 that the log does not.*restore it from git/)
  const aug = planPostings(buildJournal(entity([]), { to: "2026-08-28" }), AFAS, readLog(file), { to: "2026-08" })
  assert.deepEqual(aug.items.map((i) => `${i.kind} ${i.voucher} ${Boolean(i.gone)}`), ["reversal Rb1 true"], "b2 is in September, outside this plan")
})

test("a closed period moves a reversal and its new version to the first open month, keeping the document date; new text alone does not repost", async () => {
  const file = tmpLog()
  await postThrough(entity([bk({ id: "b1" })]), "2026-08", AFAS, file, fakeAfas())
  const plan = planPostings(buildJournal(entity([bk({ id: "b1", total_cents: 24200, vat_cents: 4200, base_cents: 20000 })]), { to: "2026-10-28" }), { ...AFAS, closed_through: "2026-09" }, readLog(file), { to: "2026-10" })
  assert.deepEqual(plan.items.map((i) => [i.voucher, i.on, i.body.FiEntryPar.Element.Fields.Peri, i.lines[0].BpDa]), [["Rb1", "2026-10-01", 10, "2026-08-10"], ["b1~2", "2026-10-01", 10, "2026-08-10"]])
  const textOnly = planPostings(buildJournal(entity([bk({ id: "b1", counterparty: "Shop B.V." })]), { to: "2026-08-28" }), AFAS, readLog(file), { to: "2026-08" })
  assert.deepEqual([textOnly.items.length, textOnly.unchanged], [0, 1])
})

test("a month with an untyped entry waits, with every month after it; a missing VAT code sends nothing; another administration's log is refused", async () => {
  const e = entity([bk({ id: "b1" }), bk({ id: "b2", date: "2026-09-03", btw_type: "", counterparty: "Railway" }), bk({ id: "b3", date: "2026-10-03", btw_type: "icl_verwerving", vat_cents: 0 })])
  const plan = planPostings(buildJournal(e, { to: "2026-10-28" }), AFAS, readLog(tmpLog()), { to: "2026-10" })
  assert.deepEqual(plan.items.map((i) => i.id), ["b1"])
  assert.deepEqual([plan.waiting.from, plan.waiting.count], ["2026-09", 2])
  assert.match(plan.waiting.untyped[0], /Railway/)
  assert.deepEqual(plan.problems, [], "a waiting entry's missing code does not block what goes")
  const sent = await sendPlan(plan, { client: fakeAfas(), file: tmpLog(), log: readLog(tmpLog()), unit: 3, held: new Set() })
  assert.deepEqual(sent.sent.map((x) => x.voucher), ["b1"])
  const noCode = planPostings(buildJournal(entity([bk({ id: "b1" })]), { to: "2026-08-28" }), { unit: 3 }, readLog(tmpLog()), { to: "2026-08" })
  await assert.rejects(sendPlan(noCode, { client: fakeAfas(), file: tmpLog(), log: readLog(tmpLog()), unit: 3, held: new Set() }), /nothing sent: no AFAS VAT code/)
  assert.throws(() => planPostings(buildJournal(e, { to: "2026-08-28" }), AFAS, { unit: 7, entries: {}, history: [] }, { to: "2026-08" }), /log is for AFAS administration 7/)
})

test("the check counts AFAS against the ledger itself: a short posting, a double posting with no log, and others' lines all show", () => {
  const j = buildJournal(entity([bk({ id: "b1" })]), { to: "2026-08-31" })
  const row = (o) => ({ Year: 2026, Period: 8, JournalId: "10", AmtDebit: 0, AmtCredit: 0, ...o })
  const rows = [row({ AccountNo: "4999", AmtDebit: 90, VoucherNo: "b1" }), row({ AccountNo: "1520", AmtDebit: 21, VoucherNo: "b1" }), row({ AccountNo: "1600", AmtCredit: 111, VoucherNo: "b1" }), row({ Period: 9, JournalId: "98", AccountNo: "4700", AmtDebit: 12.5, VoucherNo: "AFS-9" })]
  const r = compareWithAfas(j, AFAS, rows, { to: "2026-09" })
  assert.deepEqual(r.differences, [{ account: "1600", ledger: -12100, afas: -11100 }, { account: "4999", ledger: 10000, afas: 9000 }])
  assert.deepEqual(r.outside, [{ key: "journal 98 account 4700", cents: 1250 }])
  const right = rows.slice(0, 3).map((x) => ({ ...x, AmtDebit: x.AccountNo === "4999" ? 100 : x.AmtDebit, AmtCredit: x.AccountNo === "1600" ? 121 : x.AmtCredit }))
  assert.deepEqual(compareWithAfas(j, AFAS, right, { to: "2026-08" }).differences, [])
  assert.deepEqual(compareWithAfas(j, AFAS, [...right, ...right.map((x) => ({ ...x, VoucherNo: "b1~2" }))], { to: "2026-08" }).differences.map((d) => [d.account, d.afas / d.ledger]), [["1520", 2], ["1600", 2], ["4999", 2]], "posted twice shows, with no log at all")
  assert.match(compareWithAfas(j, AFAS, rows.slice(3), { to: "2026-09" }).note, /no AFAS line carries a voucher number/)
})

test("the client sends AFAS's token header, pages in a stable order, and tells a refusal from a lost answer", async () => {
  assert.throws(() => afasClient({ env: "", token: "" }), /FM_AFAS_ENV .*FM_AFAS_TOKEN .*1Password/)
  const calls = []
  const pages = [Array.from({ length: 1000 }, (_, i) => ({ i })), [{ i: 1000 }]]
  const c = afasClient({ env: "O12345AA", token: "<token><version>1</version><data>x</data></token>", fetchImpl: async (url, opts) => {
    calls.push({ url, opts })
    if (opts.method === "POST") return { ok: false, status: 500, json: async () => ({ externalMessage: "Grootboekrekening 4999 bestaat niet" }) }
    return { ok: true, json: async () => ({ rows: pages.shift() }) }
  } })
  const rows = await c.rows("Profit_Transactions_Allocated", { UnitId: 3 }, { orderBy: ["EntryNo", "SeqNo"] })
  assert.equal(rows.length, 1001)
  assert.equal(calls[0].url, "https://12345.rest.afas.online/profitrestservices/connectors/Profit_Transactions_Allocated?filterfieldids=UnitId&filtervalues=3&operatortypes=1&orderbyfieldids=EntryNo,SeqNo&skip=0&take=1000")
  assert.equal(calls[0].opts.headers.Authorization, `AfasToken ${Buffer.from("<token><version>1</version><data>x</data></token>").toString("base64")}`)
  await assert.rejects(c.post("FiEntries", {}), (err) => err.refused === true && /HTTP 500 \(Grootboekrekening 4999 bestaat niet\); AFAS refused it/.test(err.message))
  const gone = afasClient({ env: "1", token: "t", fetchImpl: async () => Promise.reject(new Error("fetch failed")) })
  await assert.rejects(gone.post("FiEntries", {}), (err) => !err.refused)
  const empty = afasClient({ env: "1", token: "t", fetchImpl: async () => ({ ok: true, status: 201, json: async () => { throw new SyntaxError("Unexpected end of JSON input") } }) })
  assert.deepEqual(await empty.post("FiEntries", {}), {}, "201 with an empty body is booked, not an error")
})

test("the mapping proposes by equal name or one keyword hit, leaves the rest open, and never takes a number on its own", () => {
  const rows = parseChart(["Rekening;Omschrijving", "1100;Bank", "1610;Crediteuren", "4999;Verzekeringen", "4520;Software en licenties", "4530;Abonnementen", "4910;Overige algemene kosten"].join("\n"))
  const chart = { "1100": { name: "Bank" }, "1600": { name: "Crediteuren" }, "4999": { name: "Overige kosten" }, "4000": { name: "Software en abonnementen" } }
  const p = Object.fromEntries(proposeMapping(["1100", "1600", "4000", "4999"], chart, rows).map((x) => [x.account, x]))
  assert.equal(p["1100"].afas, "1100")
  assert.equal(p["1600"].afas, "1610")
  assert.equal(p["4999"].afas, "4910", "by keyword; AFAS's own 4999 is another account")
  assert.equal(p["4999"].sameNumber, "Verzekeringen")
  assert.match(p["4000"].how, /open: 2 candidates/)
  assert.throws(() => parseChart("Rekening;Naam\n"), /no rows that start with an account number/)
})

test("fm afas post without --send shows the plan and its problems and sends nothing; --send without a token stops before any call", () => {
  const dir = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "afas-cli-")), "co")
  fs.cpSync(path.resolve("examples/quickstart/studio"), dir, { recursive: true })
  assert.equal(spawnSync("node", ["bin/fm.js", "run", dir, "--today", "2026-10-15"], { encoding: "utf8" }).status, 0)
  const cfg = JSON.parse(fs.readFileSync(path.join(dir, "entity.json"), "utf8"))
  const run = (...a) => spawnSync("node", ["bin/fm.js", "afas", "post", dir, "--to", "2026-09", ...a], { encoding: "utf8", env: { ...process.env, FM_AFAS_ENV: "", FM_AFAS_TOKEN: "" } })
  fs.writeFileSync(path.join(dir, "entity.json"), JSON.stringify({ ...cfg, ledger: { afas: { unit: 3 } } }))
  const probe = run()
  assert.equal(probe.status, 0, probe.stderr)
  assert.match(probe.stdout, /through 2026-09: \d+ to post/)
  assert.match(probe.stdout, /cannot be sent yet: no AFAS VAT code for/)
  const preview = JSON.parse(fs.readFileSync(path.join(dir, "afas", "preview.json"), "utf8"))
  assert.match(preview.note, /never import this file into AFAS by hand/)
  assert.ok(preview.items.length > 0)
  const send = run("--send")
  assert.notEqual(send.status, 0)
  assert.match(send.stderr, /FM_AFAS_ENV .*not set/)
  assert.ok(!fs.existsSync(path.join(dir, "afas", "posted.json")))
})

test("an entry of ours in AFAS that no log knows stops the send and shows in the check, even after it left the ledger", async () => {
  const id = (n) => `bk_${String(n).padStart(16, "0")}`
  const file = tmpLog()
  const afas = fakeAfas()
  await postThrough(entity([bk({ id: id(1) }), bk({ id: id(5), date: "2026-08-11" })]), "2026-08", AFAS, file, afas)
  // The log goes back to a commit before b5 was posted, and b5 leaves the books.
  const old = tmpLog()
  const full = readLog(file)
  delete full.entries[id(5)]
  const restoredLog = { ...full, history: full.history.filter((h) => h.id !== id(5)) }
  await assert.rejects(sendPlan(planPostings(buildJournal(entity([bk({ id: id(1) })]), { to: "2026-08-28" }), AFAS, restoredLog, { to: "2026-08" }), { client: afas, file: old, log: restoredLog, unit: 3, held: await vouchersInAfas(afas, 3) }), new RegExp(`AFAS already holds voucher\\(s\\) ${id(5)}`))
  const r = compareWithAfas(buildJournal(entity([bk({ id: id(1) })]), { to: "2026-08-31" }), AFAS, afas.booked, { to: "2026-08" })
  assert.ok(r.differences.some((d) => d.account === "1600" && d.afas === 2 * d.ledger), "the extra entry is a difference, not someone else's line")
  assert.ok(looksOurs("Rbk_0000000000000005~2") && looksOurs("d202610-0123456789abcdef") && !looksOurs("AFS-9"))
})

test("every voucher fits AFAS's 32 characters with a version and a reversal mark; an id that cannot is a problem, not a crash", () => {
  const mac = bk({ id: "bk_0123456789abcdef", date: "2026-10-12", total_cents: 172900, vat_cents: 30007, base_cents: 142893, category: "inventaris" })
  const j = buildJournal(entity([mac]), { to: "2026-12-31" })
  for (const x of j.entries) assert.ok(`R${x.id}~99`.length <= 32, x.id)
  const long = planPostings(buildJournal(entity([bk({ id: "taxhacker-0123456789abcdef0123456789" })]), { to: "2026-08-28" }), AFAS, readLog(tmpLog()), { to: "2026-08" })
  assert.match(long.problems[0], /too long for an AFAS voucher number/)
})

test("a gateway's 502, 503 or 504, or a 500 without AFAS's own error, may follow a booking: it is no refusal", async () => {
  const answer = (status, body) => afasClient({ env: "1", token: "t", fetchImpl: async () => ({ ok: false, status, json: async () => (body === undefined ? Promise.reject(new Error("html")) : body) }) })
  for (const [status, body, refused] of [[504, undefined, false], [502, undefined, false], [503, {}, false], [500, undefined, false], [500, { externalMessage: "Boekjaar is afgesloten", profitLogReference: "x" }, true], [400, {}, true], [401, {}, true]])
    await assert.rejects(answer(status, body).post("FiEntries", {}), (err) => err.refused === refused, `${status}`)
})

test("an entry moved to an earlier month, or one whose reversal waits, is never left twice in AFAS", async () => {
  const file = tmpLog()
  const afas = fakeAfas()
  const aug = entity([bk({ id: "b1" })])
  await postThrough(aug, "2026-08", AFAS, file, afas)
  const jul = entity([bk({ id: "b1", date: "2026-07-20" })])
  const moved = await postThrough(jul, "2026-08", AFAS, file, afas)
  assert.deepEqual(moved.plan.items.map((i) => `${i.kind} ${i.voucher} ${i.on}`), ["reversal Rb1 2026-08-10", "new b1~2 2026-07-20"])
  const third = await postThrough(jul, "2026-08", AFAS, file, afas)
  assert.deepEqual(third.plan.items, [], "nothing left to send")
  assert.deepEqual(afasNet(afas.booked), ledgerNet(jul, "2026-08-28"))

  // The same move while August waits on an untyped booking: the pair travels together, so the August reversal is not left behind.
  const file2 = tmpLog()
  const afas2 = fakeAfas()
  await postThrough(aug, "2026-08", AFAS, file2, afas2)
  const blocked = entity([bk({ id: "b1", date: "2026-07-20" }), bk({ id: "b2", date: "2026-08-15", btw_type: "", counterparty: "Railway" })])
  const partial = await postThrough(blocked, "2026-08", AFAS, file2, afas2)
  assert.deepEqual(partial.plan.items.map((i) => i.voucher), ["Rb1", "b1~2"])
  assert.equal(partial.plan.waiting.from, "2026-08")
  const typed = entity([bk({ id: "b1", date: "2026-07-20" }), bk({ id: "b2", date: "2026-08-15" })])
  await postThrough(typed, "2026-08", AFAS, file2, afas2)
  assert.deepEqual(afasNet(afas2.booked), ledgerNet(typed, "2026-08-28"))
})
