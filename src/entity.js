// One folder per company. Nothing is shared between two companies' folders.
//
//   <entity>/entity.json        name, KvK, BTW id, accounts, start date
//   <entity>/rules.csv          the rules (see rules.js)
//   <entity>/ledger/bank.jsonl  bank lines
//   <entity>/ledger/bookings.jsonl  invoices and receipts, with their BTW type
//   <entity>/inbox/             drop statements and booking files here; `run` imports them
//   <entity>/documents/         the invoices and receipts themselves
//   <entity>/reports/           generated returns, one file per quarter
//   <entity>/questions.md       what the machine cannot decide, written for a person
import fs from "node:fs"
import path from "node:path"
import { readJsonl, writeJsonl } from "./store.js"
import { readRules } from "./rules.js"
import { parseCsv } from "./csv.js"

export function paths(dir) {
  return {
    dir,
    config: path.join(dir, "entity.json"),
    rules: path.join(dir, "rules.csv"),
    bank: path.join(dir, "ledger", "bank.jsonl"),
    bookings: path.join(dir, "ledger", "bookings.jsonl"),
    inbox: path.join(dir, "inbox"),
    done: path.join(dir, "inbox", "done"),
    documents: path.join(dir, "documents"),
    reports: path.join(dir, "reports"),
    questions: path.join(dir, "questions.md"),
  }
}

export function initEntity(dir, { name, kvk = "", btw_id = "", start = "", lang }) {
  const p = paths(dir)
  if (fs.existsSync(p.config)) throw new Error(`${p.config} exists already`)
  for (const d of [p.inbox, p.documents, p.reports, path.dirname(p.bank)]) fs.mkdirSync(d, { recursive: true })
  fs.writeFileSync(p.config, JSON.stringify({ name, kvk, btw_id, start, accounts: [], ...(lang ? { lang } : {}) }, null, 2) + "\n")
  fs.writeFileSync(p.rules, "match,direction,btw_type,vat_rate,bank,category,status,note\n")
  return p
}

export function loadEntity(dir) {
  const p = paths(dir)
  if (!fs.existsSync(p.config)) throw new Error(`not an entity folder (no entity.json): ${dir}`)
  return {
    p,
    config: JSON.parse(fs.readFileSync(p.config, "utf8")),
    rules: readRules(p.rules),
    bank: readJsonl(p.bank),
    bookings: readJsonl(p.bookings),
    pending: readPending(p),
  }
}

/**
 * Rows the model read that still wait for a person in inbox/review/: { date, document }. They are
 * not in the ledger yet, so the return cannot see them; it stays a draft while any is waiting.
 */
export function readPending(p) {
  const dir = path.join(p.inbox, "review")
  if (!fs.existsSync(dir)) return []
  return fs.readdirSync(dir).filter((f) => f.endsWith(".csv")).sort().flatMap((f) => {
    const [head = [], ...rows] = parseCsv(fs.readFileSync(path.join(dir, f), "utf8"))
    const col = (name) => head.indexOf(name)
    return rows.map((r) => ({ date: r[col("date")] || "", document: r[col("document")] || f }))
  })
}

export function saveLedger(e) {
  writeJsonl(e.p.bank, e.bank)
  writeJsonl(e.p.bookings, e.bookings)
}
