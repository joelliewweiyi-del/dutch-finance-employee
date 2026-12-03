// AFAS must hold each entry once: a changed entry goes as a reversal plus the new version, and the log holds only what AFAS accepted.
import { test } from "node:test"
import assert from "node:assert/strict"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { spawnSync } from "node:child_process"
import { buildJournal } from "../src/ledger.js"
import { planPostings, sendPlan, readLog } from "../src/afas-post.js"
import { compareWithAfas } from "../src/afas-check.js"
import { afasClient } from "../src/afas-client.js"
import { parseChart, proposeMapping } from "../src/afas-map.js"

const IBAN = "NL00QNTO0000000001"
const AFAS = { unit: 3, vat: { binnenland21: "5", geen: "0" } }
const entity = (bookings, bank = []) => ({ config: { name: "V", start: "2026-07-01", accounts: [{ bank: "qonto", iban: IBAN }] }, rules: [], bookings, bank })
const bk = (o) => ({ id: o.id, date: "2026-08-10", direction: "expense", counterparty: "Shop", total_cents: 12100, vat_cents: 2100, base_cents: 10000, vat_rate: 21, btw_type: "binnenland", status: "approved", documents: ["documents/x.pdf"], ...o })
const pay = (o) => ({ account: IBAN, counterparty: "X", description: "", match_status: "missing", ...o })
const tmpLog = () => path.join(fs.mkdtempSync(path.join(os.tmpdir(), "afas-log-")), "posted.json")

// A fake AFAS that books what it gets, numbers each entry, and refuses on request.
function fakeAfas({ refuse = () => false } = {}) {
  const booked = []
  let n = 100
  return {
    booked,
    async post(connector, body) {
      if (refuse(body)) throw new Error("AFAS POST FiEntries: HTTP 500 (Periode is afgesloten)")
      const par = body.FiEntryPar.Element
      const no = ++n
      for (const l of par.Objects.FiEntries.Element) booked.push({ UnitId: par.Fields.UnId, Year: par.Fields.Year, Period: par.Fields.Peri, JournalId: par.Fields.JoCo, AccountNo: l.Fields.AcNr, AmtDebit: l.Fields.AmDe, AmtCredit: l.Fields.AmCr, VoucherNo: l.Fields.BpNr, EntryNo: no })
      return { results: { FiEntryPar: { UnId: String(par.Fields.UnId), EnNo: String(no) } } }
    },
  }
}

async function postThrough(e, to, afas, log, file, client) {
  const plan = planPostings(buildJournal(e, { to: `${to}-28` }), afas, log, { to })
  return { plan, r: await sendPlan(plan, { client, file, log, unit: afas.unit }) }
}

test("posting twice sends nothing new; a changed entry goes as one reversal and one new entry; AFAS's net is the ledger's", async () => {
  const file = tmpLog()
  const afas = fakeAfas()
  const bookings = [bk({ id: "b1" }), bk({ id: "b2", date: "2026-08-12" })]
  const bank = [pay({ id: "l1", date: "2026-08-20", amount_cents: -5000, counterparty: "UNKNOWN" })]
  let log = readLog(file)
  const first = await postThrough(entity(bookings, bank), "2026-08", AFAS, log, file, afas)
  assert.deepEqual(first.plan.items.map((i) => i.kind), ["new", "new", "new"])
  assert.equal(first.r.failed, null)
  log = readLog(file)
  assert.equal(Object.keys(log.entries).length, 3)
  assert.equal(log.entries.b1.afas_entry, "101")

  const again = planPostings(buildJournal(entity(bookings, bank), { to: "2026-08-28" }), AFAS, log, { to: "2026-08" })
  assert.deepEqual([again.items.length, again.unchanged], [0, 3])

  // The bank line's invoice arrives: the payment leaves Vraagposten, so its entry changes.
  const invoice = bk({ id: "b3", date: "2026-08-19", total_cents: 5000, vat_cents: 0, base_cents: 5000, btw_type: "geen", vat_rate: null, counterparty: "UNKNOWN" })
  const matched = [{ ...bank[0], match_status: "matched", booking_id: "b3" }]
  const second = await postThrough(entity([...bookings, invoice], matched), "2026-08", AFAS, log, file, afas)
  assert.deepEqual(second.plan.items.map((i) => `${i.kind} ${i.id}`), ["reversal l1", "new b3", "new l1"])
  const rev = second.plan.items[0].lines
  assert.ok(rev.every((l) => l.BpNr === "Rl1" && /^Correctie: /.test(l.Ds)))
  log = readLog(file)
  const byAccount = {}
  for (const b of afas.booked) byAccount[b.AccountNo] = Math.round(((byAccount[b.AccountNo] || 0) + b.AmtDebit * 100 - b.AmtCredit * 100))
  assert.equal(byAccount["1900"], 0, "Vraagposten back to zero in AFAS")
  assert.deepEqual(compareWithAfas(log, afas.booked).differences, [])
})

test("an entry that leaves the ledger is reversed; a refusal half way leaves the log equal to what AFAS holds, and a rerun goes on", async () => {
  const file = tmpLog()
  const afas = fakeAfas()
  let log = readLog(file)
  await postThrough(entity([bk({ id: "b1" }), bk({ id: "b2" })]), "2026-08", AFAS, log, file, afas)
  log = readLog(file)
  const gone = planPostings(buildJournal(entity([bk({ id: "b1" })]), { to: "2026-08-28" }), AFAS, log, { to: "2026-08" })
  assert.deepEqual(gone.items.map((i) => `${i.kind} ${i.id} ${Boolean(i.gone)}`), ["reversal b2 true"])

  const shaky = fakeAfas({ refuse: (body) => body.FiEntryPar.Element.Objects.FiEntries.Element[0].Fields.BpNr === "b4" })
  const file2 = tmpLog()
  let log2 = readLog(file2)
  const r = await postThrough(entity([bk({ id: "b3" }), bk({ id: "b4", date: "2026-08-11" }), bk({ id: "b5", date: "2026-08-12" })]), "2026-08", AFAS, log2, file2, shaky)
  assert.deepEqual(r.r.sent.map((s) => s.id), ["b3"])
  assert.match(r.r.failed.error, /Periode is afgesloten/)
  log2 = readLog(file2)
  assert.deepEqual(Object.keys(log2.entries), ["b3"])
  assert.deepEqual(compareWithAfas(log2, shaky.booked).differences, [])
  const rerun = await postThrough(entity([bk({ id: "b3" }), bk({ id: "b4", date: "2026-08-11" }), bk({ id: "b5", date: "2026-08-12" })]), "2026-08", AFAS, log2, file2, fakeAfas())
  assert.deepEqual(rerun.plan.items.map((i) => i.id), ["b4", "b5"])
})

test("a month with an untyped entry waits, with every month after it; a missing VAT code sends nothing; another administration's log is refused", async () => {
  const e = entity([bk({ id: "b1" }), bk({ id: "b2", date: "2026-09-03", btw_type: "", counterparty: "Railway" }), bk({ id: "b3", date: "2026-10-03" })])
  const plan = planPostings(buildJournal(e, { to: "2026-10-28" }), AFAS, readLog(tmpLog()), { to: "2026-10" })
  assert.deepEqual(plan.items.map((i) => i.id), ["b1"])
  assert.equal(plan.waiting.from, "2026-09")
  assert.equal(plan.waiting.count, 2)
  assert.match(plan.waiting.untyped[0], /Railway/)
  const noCode = planPostings(buildJournal(entity([bk({ id: "b1" })]), { to: "2026-08-28" }), { unit: 3 }, readLog(tmpLog()), { to: "2026-08" })
  await assert.rejects(sendPlan(noCode, { client: fakeAfas(), file: tmpLog(), log: readLog(tmpLog()), unit: 3 }), /nothing sent: no AFAS VAT code/)
  assert.throws(() => planPostings(buildJournal(e, { to: "2026-08-28" }), AFAS, { unit: 7, entries: {}, history: [] }, { to: "2026-08" }), /log is for AFAS administration 7/)
})

test("the check names a difference by period and account, and lists what others booked", () => {
  const log = { unit: 3, entries: { b1: { date: "2026-08-10", journal: "inkoop", lines: [{ BpNr: "b1", AcNr: "4999", AmDe: 100, AmCr: 0 }, { BpNr: "b1", AcNr: "1600", AmDe: 0, AmCr: 100 }] } }, history: [] }
  const rows = [
    { Year: 2026, Period: 8, JournalId: "10", AccountNo: "4999", AmtDebit: 90, AmtCredit: 0, VoucherNo: "b1" },
    { Year: 2026, Period: 8, JournalId: "10", AccountNo: "1600", AmtDebit: 0, AmtCredit: 90, VoucherNo: "b1" },
    { Year: 2026, Period: 9, JournalId: "98", AccountNo: "4700", AmtDebit: 12.5, AmtCredit: 0, VoucherNo: "AFS-9" },
  ]
  const r = compareWithAfas(log, rows)
  assert.deepEqual(r.differences, [{ key: "2026-08 1600", posted: -10000, afas: -9000 }, { key: "2026-08 4999", posted: 10000, afas: 9000 }])
  assert.deepEqual(r.outside, [{ key: "journal 98 2026-09 4700", cents: 1250 }])
  assert.match(compareWithAfas(log, rows.slice(2)).note, /no AFAS line carries a voucher number/)
})

test("the client sends AFAS's token header, pages through a GetConnector, and an error says what to do", async () => {
  assert.throws(() => afasClient({ env: "", token: "" }), /FM_AFAS_ENV .*FM_AFAS_TOKEN .*1Password/)
  const calls = []
  const pages = [Array.from({ length: 1000 }, (_, i) => ({ i })), [{ i: 1000 }]]
  const c = afasClient({ env: "O12345AA", token: "<token><version>1</version><data>x</data></token>", fetchImpl: async (url, opts) => {
    calls.push({ url, opts })
    if (opts.method === "POST") return { ok: false, status: 500, json: async () => ({ externalMessage: "Grootboekrekening 4999 bestaat niet" }) }
    return { ok: true, json: async () => ({ rows: pages.shift() }) }
  } })
  const rows = await c.rows("Profit_Transactions_Allocated", { UnitId: 3 })
  assert.equal(rows.length, 1001)
  assert.match(calls[0].url, /^https:\/\/12345\.rest\.afas\.online\/profitrestservices\/connectors\/Profit_Transactions_Allocated\?filterfieldids=UnitId&filtervalues=3&operatortypes=1&skip=0&take=1000$/)
  assert.equal(calls[0].opts.headers.Authorization, `AfasToken ${Buffer.from("<token><version>1</version><data>x</data></token>").toString("base64")}`)
  await assert.rejects(c.post("FiEntries", {}), /HTTP 500 \(Grootboekrekening 4999 bestaat niet\); AFAS refused it/)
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

test("fm afas post without --send writes the payloads and sends nothing; --send without a token stops before any call", () => {
  const dir = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "afas-cli-")), "co")
  fs.cpSync(path.resolve("examples/quickstart/studio"), dir, { recursive: true })
  assert.equal(spawnSync("node", ["bin/fm.js", "run", dir, "--today", "2026-10-15"], { encoding: "utf8" }).status, 0)
  const cfg = JSON.parse(fs.readFileSync(path.join(dir, "entity.json"), "utf8"))
  const run = (...a) => spawnSync("node", ["bin/fm.js", "afas", "post", dir, "--to", "2026-09", ...a], { encoding: "utf8", env: { ...process.env, FM_AFAS_ENV: "", FM_AFAS_TOKEN: "" } })
  fs.writeFileSync(path.join(dir, "entity.json"), JSON.stringify({ ...cfg, ledger: { afas: { unit: 3 } } }))
  const probe = run()
  assert.notEqual(probe.status, 0)
  assert.ok(!fs.existsSync(path.join(dir, "afas", "outbox")), "no payloads without VAT codes")
  const codes = Object.fromEntries([...probe.stderr.matchAll(/no AFAS VAT code for "([^"]+)"/g)].map((m, i) => [m[1], String(i + 1)]))
  fs.writeFileSync(path.join(dir, "entity.json"), JSON.stringify({ ...cfg, ledger: { afas: { unit: 3, vat: codes } } }))
  const dry = run()
  assert.equal(dry.status, 0, dry.stderr)
  assert.match(dry.stdout, /through 2026-09: \d+ to post, 0 reversal\(s\), 0 already in AFAS/)
  assert.match(dry.stdout, /Nothing sent/)
  assert.ok(fs.readdirSync(path.join(dir, "afas", "outbox")).length > 0)
  assert.ok(!fs.existsSync(path.join(dir, "afas", "posted.json")))
  const send = run("--send")
  assert.notEqual(send.status, 0)
  assert.match(send.stderr, /FM_AFAS_ENV .*not set/)
  assert.ok(!fs.existsSync(path.join(dir, "afas", "posted.json")))
})
