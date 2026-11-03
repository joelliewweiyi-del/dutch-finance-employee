// The gate: a second judge on what the reader read. Jev is stubbed; no network.
import { test } from "node:test"
import assert from "node:assert/strict"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { verdict, verifyQuestions, jevGate, makeGate, composeBtwType, JEV_URL } from "../src/agent/gate.js"
import { readNewDocuments, gateNote, COPY_PROMPT } from "../src/agent/read.js"

const read = { date: "2026-05-21", total: "121.00", vat: "21.00", btw_type: "binnenland" }
const agreeing = {
  date: { noul: 0.97 }, total: { noul: 0.99 }, vat: { noul: 0.95 },
  supplier_location: { choice: "netherlands" }, dutch_btw_charged: { noul: 0.9 }, reverse_charge: { noul: 0.01 }, foreign_vat: { noul: 0.02 }, exempt_kind: { noul: 0.05 },
}

test("Jev agreeing on every value marks the row checked twice", () => {
  const v = verdict(agreeing, read)
  assert.equal(v.agree, true)
  assert.deepEqual(v.fields, { date: true, total: true, vat: true, btw_type: true })
  assert.equal(gateNote(v), "checked twice (Jev agrees: date, total, BTW, BTW type)")
})

test("one doubt is enough to send the person to that field, by name", () => {
  const v = verdict({ ...agreeing, total: { noul: 0.04 }, supplier_location: { choice: "outside_eu" }, dutch_btw_charged: { noul: 0.05 } }, read)
  assert.equal(v.agree, false)
  assert.equal(gateNote(v), "CHECK: Jev doubts the total (p 0.04); Jev reads BTW type import")
})

test("the BTW statements combine with the tuned thresholds: a weak sign of Dutch BTW still counts", () => {
  const a = (o) => ({ supplier_location: { choice: "netherlands" }, dutch_btw_charged: { noul: 0 }, reverse_charge: { noul: 0 }, foreign_vat: { noul: 0 }, exempt_kind: { noul: 0 }, ...o })
  assert.equal(composeBtwType(a({ dutch_btw_charged: { noul: 0.25 } })), "binnenland", "0.2 was the best threshold on the tuning half")
  assert.equal(composeBtwType(a({ reverse_charge: { noul: 0.7 } })), "verlegd")
  assert.equal(composeBtwType(a({ supplier_location: { choice: "eu_other" } })), "icl_verwerving")
  assert.equal(composeBtwType(a({ foreign_vat: { noul: 0.5 }, supplier_location: { choice: "eu_other" } })), "buitenlandse_btw")
})

test("only values the reader gave are checked, as plain statements Jev can judge literally", () => {
  const q = verifyQuestions({ date: "30 Sept", total: "20,79", vat: "0" })
  assert.deepEqual(Object.keys(q), ["total"], "no clear date, and a zero BTW is nothing to verify")
  assert.match(q.total.instructions, /is € 20,79\.$/)
  assert.match(verifyQuestions(read).date.instructions, /21-05-2026 \(day-month-year\)/)
})

test("one call per document: company, text and every question; busy is retried, a refusal is final", async () => {
  const calls = []
  let n = 0
  const fetchImpl = async (url, init) => {
    calls.push({ url, body: JSON.parse(init.body), auth: init.headers.Authorization })
    if (n++ === 0) return { ok: false, status: 429 }
    return { ok: true, json: async () => ({ answers: agreeing, usage: { cost: 0.0004 } }) }
  }
  const gate = jevGate({ apiKey: "k", fetchImpl, retries: 2 })
  const r = await gate.check("Factuur Leverancier B.V. totaal 121,00", read, { name: "Test B.V.", kvk: "12345678", accounts: [{ iban: "NL00TEST0000000001" }] })
  assert.equal(r.agree, true)
  assert.equal(calls.length, 2)
  assert.equal(calls[1].url, JEV_URL)
  assert.equal(calls[1].auth, "Bearer k")
  assert.equal(calls[1].body.model, "typesafe/jev-1.13")
  assert.deepEqual(calls[1].body.state.company, { name: "Test B.V.", kvk: "12345678", ibans: ["NL00TEST0000000001"] })
  assert.deepEqual(Object.keys(calls[1].body.questions).sort(), ["date", "dutch_btw_charged", "exempt_kind", "foreign_vat", "reverse_charge", "supplier_location", "total", "vat"])
  const refused = jevGate({ apiKey: "k", fetchImpl: async () => ({ ok: false, status: 401 }) })
  await assert.rejects(refused.check("x", read, { name: "T" }), /Jev: HTTP 401/)
})

test("the gate comes from the settings; without a key it is an error, not a silent skip", () => {
  assert.equal(makeGate({ provider: "none" }, [], () => null), null)
  assert.throws(() => makeGate({ provider: "jev", secret: "x" }, [], () => null), /needs an OpenRouter API key/)
  const mine = { check: async () => ({}) }
  assert.equal(makeGate({ provider: "jev" }, [{ gate: mine }], () => null), mine)
})

test("reading with a gate: a text document is checked against its text, a scan against a copy made in a call of its own", async () => {
  const dir = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "fm-gate-")), "co")
  fs.mkdirSync(path.join(dir, "documents"), { recursive: true })
  fs.writeFileSync(path.join(dir, "entity.json"), JSON.stringify({ name: "Test B.V." }))
  fs.writeFileSync(path.join(dir, "documents", "a.txt"), "Factuur 1 van Leverancier B.V. aan Test B.V., datum 21-05-2026, totaal 121,00 waarvan btw 21,00.")
  fs.writeFileSync(path.join(dir, "documents", "b.png"), "png")
  const SCAN = "LEVERANCIER B.V.\nBon 21-05-2026\nTotaal 121,00\nBTW 21% 21,00"
  const asked = []
  const model = {
    ask: (prompt, opts) => {
      asked.push({ copy: prompt === COPY_PROMPT, file: opts.file })
      if (prompt === COPY_PROMPT) return SCAN
      return JSON.stringify({ date: "2026-05-21", direction: "expense", counterparty: "Leverancier B.V.", total: "121.00", vat: "21.00", vat_rate: 21, btw_type: "binnenland", confidence: "high" })
    },
  }
  const seen = []
  const gate = { check: async (text, r) => (seen.push(text), { agree: true, fields: { date: true, total: true, vat: true, btw_type: true }, notes: [] }) }
  const r = await readNewDocuments(dir, { model, tiers: {}, today: "2026-06-01", gate })
  assert.equal(r.read, 2)
  const csv = fs.readFileSync(path.join(dir, "inbox/review/model-read-2026-06-01.csv"), "utf8")
  assert.match(csv, /documents\/a\.txt,.*checked twice \(Jev agrees: date, total, BTW, BTW type\)/)
  assert.match(csv, /documents\/b\.png,.*checked twice against a copy of the scan \(Jev agrees/)
  assert.equal(seen.length, 2)
  assert.equal(seen[1], SCAN, "the gate reads the copy, never the model's own answer")
  assert.deepEqual(asked.filter((a) => a.copy).map((a) => path.basename(a.file)), ["b.png"], "only the scan is copied")
  fs.rmSync(path.join(dir, "inbox"), { recursive: true })
  const broken = { check: async () => { throw new Error("Jev: HTTP 503") } }
  await readNewDocuments(dir, { model, tiers: {}, today: "2026-06-02", gate: broken })
  assert.match(fs.readFileSync(path.join(dir, "inbox/review/model-read-2026-06-02.csv"), "utf8"), /second check failed: Jev: HTTP 503/)
  // A copy too short to check against is said, never passed off as a check.
  fs.rmSync(path.join(dir, "inbox"), { recursive: true })
  const blank = { ask: (prompt, opts) => (prompt === COPY_PROMPT ? "" : model.ask(prompt, opts)) }
  await readNewDocuments(dir, { model: blank, tiers: {}, today: "2026-06-03", gate })
  assert.match(fs.readFileSync(path.join(dir, "inbox/review/model-read-2026-06-03.csv"), "utf8"), /documents\/b\.png,.*not checked twice: the scan could not be copied to text/)
})

test("a gate doubt on a scan keeps the CHECK marker, so the review screen shows it in colour", () => {
  assert.match(gateNote({ agree: false, copy: true, fields: { date: false }, notes: ["Jev doubts the date"] }), /^CHECK: Jev doubts the date \(checked against a copy of the scan\)$/)
})
