// The ledger is checked against counts it does not make: the bank's own balance and the filed return; the opening balance is the accountant's.
import { test } from "node:test"
import assert from "node:assert/strict"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { spawnSync } from "node:child_process"
import { buildJournal, crossChecks, statements } from "../src/ledger.js"
import { fetchQontoBalance } from "../src/import/qonto.js"
import { fetchQonto } from "../src/agent/fetch.js"
import { postable } from "../src/afas.js"

const IBAN = "NL00QNTO0000000001"
const bk = (o) => ({ id: o.id, date: "2026-08-10", direction: "expense", counterparty: "Shop", total_cents: 12100, vat_cents: 2100, base_cents: 10000, vat_rate: 21, btw_type: "binnenland", status: "approved", documents: ["documents/x.pdf"], ...o })
const line = (o) => ({ account: IBAN, counterparty: "X", description: "", match_status: "missing", ...o })
const entity = (bookings, bank, config = {}, dir) => ({ config: { name: "V", start: "2026-07-01", accounts: [{ bank: "qonto", iban: IBAN }], ...config }, rules: [], bookings, bank, ...(dir ? { p: { dir } } : {}) })
const check = (e, to, re) => crossChecks(e, buildJournal(e, { to }), { to }).filter((c) => re.test(c.check))

test("Qonto's own account balance is compared with the ledger's bank account at the moment it was fetched", async () => {
  const bank = [line({ id: "l1", date: "2026-08-01", amount_cents: 50000, balance_after_cents: 50000 }), line({ id: "l2", date: "2026-08-05", amount_cents: -12100, balance_after_cents: 37900 })]
  const ok = check(entity([], bank, { balances: { [IBAN]: { cents: 37900, at: "2026-08-06T07:00:00Z" } } }), "2026-08-07", /own account balance/)
  assert.deepEqual(ok.map((c) => [c.ledger, c.source, c.ok]), [[37900, 37900, true]])
  const off = check(entity([], bank, { balances: { [IBAN]: { cents: 40000, at: "2026-08-06T07:00:00Z" } } }), "2026-08-07", /own account balance/)
  assert.equal(off[0].ok, false)
  assert.match(off[0].note, /a missing line, explains a difference/)
  const old = check(entity([], bank, { balances: { [IBAN]: { cents: 37900, at: "2026-08-06T07:00:00Z" } } }), "2026-08-31", /balance is old/)
  assert.match(old[0].note, /last balance is of 2026-08-06: the daily Qonto fetch failed/)
  assert.match(check(entity([], bank), "2026-08-31", /own account balance/)[0].note, /Qonto gave no balance yet/)
  assert.deepEqual(check(entity([], bank, { balances: { [IBAN]: { cents: 1, at: "2026-08-06T07:00:00Z" } } }), "2026-08-05", /own account balance/), [], "a balance from after the ledger's date is not compared")
  const seen = []
  const b = await fetchQontoBalance({ login: "u", secretKey: "k", iban: IBAN, now: () => "2026-08-06T07:00:00Z", fetchImpl: async (url, o) => (seen.push([url, o.headers.Authorization]), { ok: true, json: async () => ({ organization: { bank_accounts: [{ iban: "NL99OTHER", balance_cents: 1 }, { iban: IBAN, balance_cents: 37900 }] } }) }) })
  assert.deepEqual(b, { cents: 37900, at: "2026-08-06T07:00:00Z" })
  assert.deepEqual(seen, [["https://thirdparty.qonto.com/v2/organization", "u:k"]])
  assert.equal(await fetchQontoBalance({ login: "u", secretKey: "k", iban: IBAN, fetchImpl: async () => ({ ok: false, status: 403 }) }), null)
})

test("a filed quarter's 5a, 5b and 5c are compared with the books, and a change since filing is named from the snapshot", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "filed-"))
  const filed = [bk({ id: "b1" })]
  fs.mkdirSync(path.join(dir, "returns"))
  const config = { filed: { "2026-Q3": "2026-10-26" }, filed_figures: { "2026-Q3": { "5a": 0, "5b": 21, "5c": -21 } } }
  fs.writeFileSync(path.join(dir, "returns", "2026-Q3-filed-bookings.json"), JSON.stringify({ bookings: [{ id: "b1", date: "2026-08-10", counterparty: "Shop", direction: "expense", btw_type: "binnenland", vat_rate: 21, total_cents: 12100, vat_cents: 2100, status: "approved" }] }))
  const same = check(entity(filed, [], config, dir), "2026-10-31", /against the filed return/)
  assert.equal(same.length, 3)
  assert.ok(same.every((c) => c.ok))
  const later = [bk({ id: "b1", vat_cents: 2500, total_cents: 12500 }), bk({ id: "b2", date: "2026-09-02", counterparty: "OpenAI", btw_type: "import", vat_cents: 0, base_cents: 1000, total_cents: 1000, vat_rate: null })]
  const diff = check(entity(later, [], config, dir), "2026-10-31", /5b against the filed return/)[0]
  assert.equal(diff.ok, false)
  assert.deepEqual([diff.ledger, diff.source], [2800, 2100], "25,00 + 21 % of 10,00 reverse-charged = 27,10, rounded up")
  assert.match(diff.note, /added 2026-09-02 OpenAI .*\(import\)/)
  assert.match(diff.note, /changed 2026-08-10 Shop .*total_cents 12100 → 12500, vat_cents 2100 → 2500/)
  const noSnap = check(entity(later, [], config, fs.mkdtempSync(path.join(os.tmpdir(), "nosnap-"))), "2026-10-31", /5b against/)[0]
  assert.match(noSnap.note, /no snapshot of the filed bookings/)
})

test("fm filed records the figures and keeps the quarter's bookings", () => {
  const dir = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "filed-cli-")), "co")
  fs.cpSync(path.resolve("examples/quickstart/studio"), dir, { recursive: true })
  assert.equal(spawnSync("node", ["bin/fm.js", "run", dir, "--today", "2026-10-15"], { encoding: "utf8" }).status, 0)
  const r = spawnSync("node", ["bin/fm.js", "filed", dir, "2026-Q3", "--date", "2026-10-20", "--5a", "100", "--5b", "40", "--5c", "60"], { encoding: "utf8" })
  assert.equal(r.status, 0, r.stderr)
  const cfg = JSON.parse(fs.readFileSync(path.join(dir, "entity.json"), "utf8"))
  assert.equal(cfg.filed["2026-Q3"], "2026-10-20", "the date stays a string: reports read it as one")
  assert.deepEqual(cfg.filed_figures["2026-Q3"], { "5a": 100, "5b": 40, "5c": 60 })
  const snap = JSON.parse(fs.readFileSync(path.join(dir, "returns", "2026-Q3-filed-bookings.json"), "utf8"))
  assert.ok(snap.bookings.length > 0 && snap.bookings.every((b) => b.date >= "2026-07-01" && b.date <= "2026-09-30"))
  assert.notEqual(spawnSync("node", ["bin/fm.js", "filed", dir, "2026-Q3", "--date", "2026-10-20", "--5a", "1.671"], { encoding: "utf8" }).status, 0)
  const bare = spawnSync("node", ["bin/fm.js", "filed", dir, "2026-Q3", "--date", "2026-10-20", "--5a", "--5b", "288"], { encoding: "utf8" })
  assert.notEqual(bare.status, 0, "--5a without a figure is not stored as 1")
})

test("the opening balance comes from entity.json, must balance, is named when missing, and goes to AFAS only when asked", () => {
  const bank = [line({ id: "l1", date: "2026-08-01", amount_cents: 1000, balance_after_cents: 51000 })]
  const none = buildJournal(entity([], []), { to: "2026-08-31" })
  assert.ok(none.flags.some((f) => f.key === "opening" && /No opening balance: share capital/.test(f.text)))
  const opening = { date: "2026-07-01", lines: [{ account: "1100", amount: 500 }, { account: "0500", amount: -500 }] }
  const e = entity([], bank, { ledger: { opening } })
  const j = buildJournal(e, { to: "2026-08-31" })
  assert.ok(!j.flags.some((f) => f.key === "opening"))
  const s = statements(j, { from: "2026-07-01", to: "2026-08-31" })
  assert.deepEqual(s.balance.equity.find((r) => r.account === "0500"), { account: "0500", name: "Geplaatst kapitaal", cents: 50000 })
  assert.equal(s.balance.totalAssets, s.balance.totalLiabilities)
  const chain = crossChecks(e, j, { to: "2026-08-31" }).find((c) => /balance chain/.test(c.check))
  assert.deepEqual([chain.ledger, chain.source, chain.ok], [51000, 51000, true], "the bank's opening is in the opening entry, not added twice")
  assert.throws(() => buildJournal(entity([], [], { ledger: { opening: { date: "2026-07-01", lines: [{ account: "1100", amount: 500 }, { account: "0500", amount: -400 }] } } }), { to: "2026-08-31" }), /journal entry opening does not balance/)
  for (const bad of [{}, { date: "" }, { date: "2026-07-01", lines: [{ account: "1100", amount: 500 }] }, { date: "2026-07-01", lines: [{ account: "1100", amount: "500" }, { account: "0500", amount: -500 }] }])
    assert.throws(() => buildJournal(entity([], [], { ledger: { opening: bad } }), { to: "2026-08-31" }), /needs a date .* at least two lines/, JSON.stringify(bad))
  assert.deepEqual(postable(j.entries, {}).filter((x) => x.kind === "opening"), [])
  assert.equal(postable(j.entries, { opening: true }).filter((x) => x.kind === "opening").length, 1)
})

test("the balance goes from the daily fetch through the import into entity.json, and the ledger page checks it", async () => {
  const dir = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "bal-")), "co")
  fs.cpSync(path.resolve("examples/quickstart/studio"), dir, { recursive: true })
  const cfg = JSON.parse(fs.readFileSync(path.join(dir, "entity.json"), "utf8"))
  cfg.accounts = [{ bank: "qonto", iban: IBAN }]
  fs.writeFileSync(path.join(dir, "entity.json"), JSON.stringify(cfg))
  const fetchImpl = async (url) => ({ ok: true, json: async () => (/organization/.test(url) ? { organization: { bank_accounts: [{ iban: IBAN, balance_cents: 7000 }] } } : { transactions: [{ transaction_id: "t1", amount_cents: 10000, side: "credit", settled_at: "2026-10-19T10:00:00Z", label: "Client", settled_balance_cents: 10000 }, { transaction_id: "t2", amount_cents: 3000, side: "debit", settled_at: "2026-10-19T11:00:00Z", label: "Shop", settled_balance_cents: 7000 }], meta: {} }) })
  const r = await fetchQonto(dir, { credentials: { user: "u", secret: "k" }, today: "2026-10-20", fetchImpl, clock: () => "2026-10-20T06:45:00Z" })
  assert.ok(JSON.parse(fs.readFileSync(r.files[0], "utf8")).balance.cents === 7000)
  assert.equal(spawnSync("node", ["bin/fm.js", "run", dir, "--today", "2026-10-20"], { encoding: "utf8" }).status, 0)
  assert.equal(JSON.parse(fs.readFileSync(path.join(dir, "entity.json"), "utf8")).balances[IBAN].cents, 7000)
  const page = spawnSync("node", ["bin/fm.js", "journal", dir, "--to", "2026-10-20"], { encoding: "utf8" }).stdout
  assert.match(page, /bank NL00QNTO0000000001: the bank's own account balance \| 70,00 \| 70,00 \| klopt; fetched 2026-10-20 06:45/)
})

test("fm filed keeps the first snapshot; one taken after the filing date says so", () => {
  const dir = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "snap-")), "co")
  fs.cpSync(path.resolve("examples/quickstart/studio"), dir, { recursive: true })
  assert.equal(spawnSync("node", ["bin/fm.js", "run", dir, "--today", "2026-10-15"], { encoding: "utf8" }).status, 0)
  const filed = (...a) => spawnSync("node", ["bin/fm.js", "filed", dir, "2026-Q3", "--date", "2026-10-10", "--today", "2026-10-15", ...a], { encoding: "utf8" })
  assert.match(filed().stdout, /are kept in returns\/2026-Q3-filed-bookings.json\. It was taken today, after the filing date/)
  const file = path.join(dir, "returns", "2026-Q3-filed-bookings.json")
  const first = JSON.parse(fs.readFileSync(file, "utf8"))
  fs.writeFileSync(file, JSON.stringify({ ...first, bookings: first.bookings.slice(1) }))
  const kept = fs.readFileSync(file, "utf8")
  assert.match(filed("--5a", "1").stdout, /were kept before/)
  assert.equal(fs.readFileSync(file, "utf8"), kept, "the first snapshot is what was filed; a later fm filed does not replace it")
})
