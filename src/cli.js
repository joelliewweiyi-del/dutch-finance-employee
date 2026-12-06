// fm: dutch-finance-employee on the command line. Every command takes an entity folder.
import fs from "node:fs"
import path from "node:path"
import crypto from "node:crypto"
import { initEntity, loadEntity, saveLedger } from "./entity.js"
import { importFile } from "./import/index.js"
import { upsert } from "./store.js"
import { classify, readRules, writeRules } from "./rules.js"
import { matchAll } from "./match.js"
import { computeReturn, quarterRange } from "./btw.js"
import { renderReport } from "./report.js"
import { watch, quarterOf, previousQuarter, bankCoveredUntil } from "./watch.js"
import { renderDashboard } from "./dashboard.js"
import { runModules } from "./modules/index.js"
import { buildJournal, renderLedger, filedSnapshot } from "./ledger.js"
import { postable } from "./afas.js"

const HELP = `fm — Dutch BTW bookkeeping from bank statements and invoices

  fm init <dir> --name "<company>" [--kvk N] [--btw NL...B01] [--start YYYY-MM-DD] [--lang en]
  fm import <dir> <file>...      bank statement (ING CSV/PDF, Qonto JSON) or bookings (CSV, TaxHacker dump)
  fm classify <dir>              give bookings a BTW type from rules.csv
  fm match <dir>                 link bank lines to bookings
  fm report <dir> --quarter 2026-Q3 [--out file] [--lang en]   reports are Dutch unless entity.json has "lang": "en"
  fm watch <dir> [--today YYYY-MM-DD]
  fm journal <dir> [--from YYYY-MM-DD] [--to YYYY-MM-DD]
                                 the double-entry ledger: balance sheet, profit and loss, trial balance, checks
  fm run <dir> [--today YYYY-MM-DD]   import the inbox, classify, match, write reports, watch
  fm approve <dir> "<match>"...  approve the rules with this match text (you checked them)
  fm filed <dir> 2026-Q3 --date YYYY-MM-DD [--5a N --5b N --5c N]   record that a return is filed, with its
                                 figures in whole euros; its bookings are kept to name what changes later
  fm afas post <dir> --to YYYY-MM [--send] [--no-attachments]   plan (and with --send post) the ledger to AFAS
                                 through that month; a changed entry goes as a reversal plus the new version; with
                                 ledger.afas.attachments the invoice PDFs go along as dossier items; log in afas/posted.json
  fm afas check <dir> --to YYYY-MM   AFAS's lines against the ledger, per account through that month
  fm afas map <dir> <chart.csv>  propose the AFAS account for each ledger account, from AFAS's chart export
  fm dismiss <dir> <key>...      silence a message you checked (the key is in the run output)
  fm dashboard <dir>... --out books.html [--today YYYY-MM-DD]   one page for all companies

The agent, over a books folder with finance.config.json and one folder per company:

  fm agent init <books>          create finance.config.json and entities/
  fm agent run <books> [--no-model] [--no-commit] [--quiet] [--today YYYY-MM-DD]
                                 the daily run: fetch, import, read, propose, watch, dashboard
  fm agent schedule <books> [--install]   print (or register) the daily task
  fm agent review <books> [--port 4377] [--open]   approve what the model read, next to the document

Exit code 0 means done. 1 means an error. Output of run and watch is JSON.`

function args(argv) {
  const pos = []
  const opt = {}
  for (let i = 0; i < argv.length; i++) {
    if (argv[i].startsWith("--")) opt[argv[i].slice(2)] = argv[i + 1]?.startsWith("--") || argv[i + 1] === undefined ? true : argv[++i]
    else pos.push(argv[i])
  }
  return { pos, opt }
}

function today(opt) {
  return opt.today || new Date().toISOString().slice(0, 10)
}

function sameBytes(a, b) {
  const h = (f) => crypto.createHash("sha256").update(fs.readFileSync(f)).digest("hex")
  return h(a) === h(b)
}

/** A free name in `dir` for `file`: its own name, or name-2, name-3... A file with equal bytes is reused. */
export function placeFor(dir, file) {
  const ext = path.extname(file)
  const base = path.basename(file, ext)
  for (let i = 1; ; i++) {
    const dest = path.join(dir, i === 1 ? `${base}${ext}` : `${base}-${i}${ext}`)
    if (!fs.existsSync(dest)) return { dest, exists: false }
    if (sameBytes(dest, file)) return { dest, exists: true }
  }
}

function importInto(e, file) {
  const r = importFile(file)
  if (r.kind === "bank") {
    const added = upsert(e.p.bank, r.records, { fill: ["balance_after_cents", "counterparty_iban"] })
    // Remember how far this account's data reaches, so a quiet end of month does not look incomplete.
    if (r.coverage && !(e.config.coverage?.[r.coverage.account] >= r.coverage.until)) {
      e.config.coverage = { ...(e.config.coverage || {}), [r.coverage.account]: r.coverage.until }
      fs.writeFileSync(e.p.config, JSON.stringify(e.config, null, 2) + "\n")
    }
    if (r.balance && !(e.config.balances?.[r.balance.account]?.at >= r.balance.at)) {
      e.config.balances = { ...(e.config.balances || {}), [r.balance.account]: { cents: r.balance.cents, at: r.balance.at } }
      fs.writeFileSync(e.p.config, JSON.stringify(e.config, null, 2) + "\n")
    }
    return { file, format: r.format, ...added }
  }
  if (r.kind === "bookings") return { file, format: r.format, ...upsert(e.p.bookings, r.records) }
  fs.mkdirSync(e.p.documents, { recursive: true })
  const { dest, exists } = placeFor(e.p.documents, file)
  if (!exists) fs.copyFileSync(file, dest)
  return { file, format: r.format, document: path.relative(e.p.dir, dest).replace(/\\/g, "/"), ...(r.note ? { note: r.note } : {}) }
}

function refresh(dir) {
  const e = loadEntity(dir)
  // A listed document must be in the folder. A reference like taxhacker:<id> points elsewhere.
  for (const b of e.bookings) {
    const gone = (b.documents || []).filter((d) => !/^[a-z][a-z0-9+.-]+:/i.test(d) && !fs.existsSync(path.join(e.p.dir, d)))
    if (gone.length) b.documents_missing = gone
    else delete b.documents_missing
  }
  const c = classify(e.bookings, e.rules)
  const m = matchAll(e.bank, e.bookings, e.rules, { claimPattern: e.config.modules?.claims?.claim_pattern })
  saveLedger(e)
  return { e, classify: c, match: m }
}

function unbookedDocuments(e) {
  if (!fs.existsSync(e.p.documents)) return []
  const used = new Set(e.bookings.flatMap((b) => b.documents || []))
  return fs
    .readdirSync(e.p.documents)
    .filter((f) => !f.startsWith("."))
    .map((f) => `documents/${f}`)
    .filter((f) => !used.has(f))
}

function writeReport(e, quarter, t, lang = e.config.lang) {
  const { from, to, due } = quarterRange(quarter)
  const ret = computeReturn(e.bookings, { from, to }, e)
  const text = renderReport({ entity: e.config, quarter, due, ret, bankLines: e.bank, bookings: e.bookings, today: t, coveredUntil: bankCoveredUntil(e.config, e.bank), lang })
  fs.mkdirSync(e.p.reports, { recursive: true })
  const file = path.join(e.p.reports, `btw-${quarter}.md`)
  fs.writeFileSync(file, text, "utf8")
  return { quarter, file, final: ret.final, open: ret.issues.length, no_document: ret.no_document.count, "5c": ret["5c"] }
}

/** Run the modules and write each one's report to reports/<name>.md. */
function writeModules(e, t, extra) {
  const results = runModules(e, t, { coveredUntil: bankCoveredUntil(e.config, e.bank), extra })
  fs.mkdirSync(e.p.reports, { recursive: true })
  for (const m of results) if (m.markdown) fs.writeFileSync(path.join(e.p.reports, `${m.name}.md`), m.markdown + "\n", "utf8")
  return results
}

/**
 * One entity: import the inbox, classify, match, write the reports, run the watch list and the
 * modules. `extra` are modules from plugins.
 */
export function runEntity(dir, t, { extra = [] } = {}) {
  const e0 = loadEntity(dir)
  const imported = []
  if (fs.existsSync(e0.p.inbox)) {
    fs.mkdirSync(e0.p.done, { recursive: true })
    for (const f of fs.readdirSync(e0.p.inbox).sort()) {
      if (["placed.jsonl", "read-failures.json"].includes(f)) continue
      const full = path.join(e0.p.inbox, f)
      if (!fs.statSync(full).isFile() || f.startsWith(".")) continue
      try {
        imported.push(importInto(e0, full))
        const { dest, exists } = placeFor(e0.p.done, full)
        if (exists) fs.rmSync(full)
        else fs.renameSync(full, dest)
      } catch (err) {
        imported.push({ file: full, error: err.message })
      }
    }
  }
  const { e, classify: c, match } = refresh(dir)
  const reports = [previousQuarter(quarterOf(t)), quarterOf(t)]
    .filter((q) => !e.config.start || quarterRange(q).to >= e.config.start)
    .map((q) => writeReport(e, q, t))
  const result = {
    entity: e.config.name,
    today: t,
    imported,
    bank_lines: e.bank.length,
    bookings: e.bookings.length,
    match,
    unknown_counterparties: c.unknown,
    unbooked_documents: unbookedDocuments(e),
    reports,
    messages: [],
    modules: [],
  }
  const modules = writeModules(e, t, extra)
  result.messages = [...watch(e, t), ...modules.flatMap((m) => m.messages)]
  result.modules = modules.map(({ name, title, data, error, messages }) => ({ name, title, data, ...(error ? { error } : {}), messages: messages.length }))
  return result
}

/** One page for all companies. A folder without entity.json shows as "not set up". */
export function writeDashboard(dirs, out, t) {
  const list = dirs.map((d) => {
    const label = path.basename(path.resolve(d))
    if (!fs.existsSync(path.join(d, "entity.json"))) return { dir: d, label, e: null }
    return { dir: d, label, e: refresh(d).e }
  })
  fs.writeFileSync(out, renderDashboard(list, t), "utf8")
}

// Loaded on demand: the agent imports this file.
async function agent(sub, books, opt) {
  if (!books) throw new Error("give the books folder")
  if (sub === "init") {
    const { initBooks } = await import("./agent/config.js")
    return console.log(`created ${initBooks(books)}`)
  }
  if (sub === "run") {
    const { runAgent } = await import("./agent/run.js")
    const r = await runAgent(books, { today: opt.today, noModel: Boolean(opt["no-model"]), noCommit: Boolean(opt["no-commit"]), quiet: Boolean(opt.quiet) })
    console.log(`run ${r.status}, ${r.messages.length} message(s)`)
    for (const x of r.errors) console.log(`error: ${x}`)
    for (const x of r.messages) console.log(`message: ${x}`)
    if (r.notify_failed) console.log(`warning: the ${r.notify_failed} notification failed; the outbox has the messages`)
    if (r.errors.length) process.exitCode = 1
    return
  }
  if (sub === "review") {
    const { startReview, openBrowser } = await import("./agent/review.js")
    const r = await startReview(books, { port: opt.port ? Number(opt.port) : 4377 })
    console.log(`review: ${r.url}
Stop with Ctrl+C.`)
    if (opt.open) openBrowser(r.url)
    return new Promise(() => {})
  }
  if (sub === "schedule") {
    const { scheduleCommand, installSchedule } = await import("./agent/schedule.js")
    if (opt.install) return console.log(`registered:
${installSchedule(books).text}`)
    return console.log(scheduleCommand(books).text)
  }
  throw new Error(`unknown agent command ${sub}: use init, run, review or schedule`)
}

const monthEnd = (ym) => {
  if (!/^\d{4}-\d{2}$/.test(ym || "")) throw new Error("--to YYYY-MM is required: the last month to post, e.g. --to 2026-10")
  const d = new Date(Date.UTC(Number(ym.slice(0, 4)), Number(ym.slice(5, 7)), 0))
  return d.toISOString().slice(0, 10)
}

async function afasCommand(sub, dir, file, opt) {
  const { requireUnit: requireUnitOf } = await import("./afas.js")
  if (!dir) throw new Error("give the entity folder")
  const eur = (n) => n.toFixed(2)
  if (sub === "post") {
    const { planPostings, sendPlan, readLog, writeLog, logPath, vouchersInAfas, settlePending } = await import("./afas-post.js")
    const { preflightAttachments, sendAttachments, settlePendingAttachment, subjectsWith } = await import("./afas-docs.js")
    const end = monthEnd(opt.to)
    const { e } = refresh(dir)
    const afas = e.config.ledger?.afas || {}
    const j = buildJournal(e, { to: end })
    const file = logPath(e)
    const log = readLog(file)
    const attach = Boolean(afas.attachments) && !opt["no-attachments"]
    let client = null
    let held = null
    if (opt.send) {
      const { afasClient } = await import("./afas-client.js")
      client = afasClient()
      requireUnitOf(afas)
      held = await vouchersInAfas(client, afas.unit)
      const settled = settlePending(log, held)
      if (settled) {
        writeLog(file, log)
        console.log(`the unanswered call for voucher ${settled.voucher}: AFAS ${settled.booked ? "holds it, so it is in the log now" : "does not hold it, so it is planned again"}`)
      }
      if (attach && log.pending_attachment) {
        const s = settlePendingAttachment(log, await subjectsWith(client, log.pending_attachment.tag))
        writeLog(file, log)
        console.log(`the unanswered upload ${s.tag} of ${s.document}: AFAS ${s.saved ? "holds it, so it is in the log now" : "does not hold it, so it is planned again"}`)
      }
    } else {
      if (log.pending) console.log(`the call for voucher ${log.pending.voucher} has no answer yet; --send looks it up in AFAS first`)
      if (log.pending_attachment) console.log(`the upload ${log.pending_attachment.tag} has no answer yet; --send looks it up in AFAS first`)
    }
    const plan = planPostings(j, afas, log, { to: opt.to })
    // Before any call: a missing or bad file stops the send, not half of it.
    const docs = attach ? preflightAttachments(j, afas, log, { to: opt.to, dir: e.p.dir, plan }) : null
    const preview = path.join(e.p.dir, "afas", "preview.json")
    fs.mkdirSync(path.dirname(preview), { recursive: true })
    const docsPreview = docs && { items: docs.items.map(({ filePath, description, ...a }) => a), problems: docs.problems, without_documents: docs.withoutDocuments }
    fs.writeFileSync(preview, JSON.stringify({ note: "a preview: never import this file into AFAS by hand; fm afas post --send posts and keeps the log", through: opt.to, items: plan.items.map((i) => ({ kind: i.kind, voucher: i.voucher, on: i.on, body: i.body })), attachments: docsPreview }, null, 1) + "\n")
    const count = (k) => plan.items.filter((i) => i.kind === k).length
    console.log(`${e.config.name}: through ${opt.to}: ${count("new")} to post, ${count("reversal")} reversal(s), ${plan.unchanged} unchanged since the log. Preview in ${preview}`)
    for (const i of plan.items) console.log(`  ${i.kind === "new" ? "+" : "-"} ${i.on}${i.on !== i.date ? ` (dated ${i.date}; its period is closed)` : ""} ${i.journal} ${i.voucher}${i.gone ? " (left the ledger)" : ""} ${eur(i.lines.reduce((s, l) => s + l.AmDe, 0))}`)
    if (plan.waiting) console.log(`waiting: ${plan.waiting.count} item(s) from ${plan.waiting.from} on, because these have no BTW type:\n${plan.waiting.untyped.map((t) => `  ${t}`).join("\n")}`)
    if (plan.problems.length) console.log(`cannot be sent yet: ${plan.problems.join("; ")}. Add the codes to entity.json "ledger.afas".`)
    if (docs) {
      console.log(`${docs.items.length} document(s) to upload as dossier items on their creditor invoice`)
      for (const a of docs.items) console.log(`  ^ ${a.voucher} invoice ${a.invoice_id} ${a.document} (${a.bytes} bytes)`)
      if (docs.withoutDocuments.length) console.log(`no document in the folder for ${docs.withoutDocuments.length} creditor invoice(s), so AFAS gets none for them:\n${docs.withoutDocuments.map((t) => `  ${t}`).join("\n")}`)
      if (docs.problems.length) console.log(`documents that cannot be sent:\n${docs.problems.map((t) => `  ${t}`).join("\n")}`)
    } else if (afas.attachments) console.log("--no-attachments: no document goes to AFAS on this run; a later run without it uploads them")
    if (!opt.send) return console.log("Nothing sent. Run again with --send to post.")
    if (docs?.problems.length) throw new Error(`nothing sent: ${docs.problems.length} document(s) cannot be sent (listed above). Restore or fix them, or pass --no-attachments to post without PDFs.`)
    const r = await sendPlan(plan, { client, file, log, unit: afas.unit, held })
    console.log(`sent ${r.sent.length} of ${plan.items.length}; the log is ${file}`)
    if (r.failed) {
      process.exitCode = 1
      // Documents wait: the next --send posts the rest and then uploads every document still missing.
      return console.log(`stopped at ${r.failed.item.kind} ${r.failed.item.voucher}: ${r.failed.error}${r.failed.unknown ? "" : ". What was sent before it is in the log; run again after the fix and it goes on from there."}${docs?.items.length ? " No document was uploaded on this run." : ""}`)
    }
    if (!docs) return
    const u = await sendAttachments(docs, { client, file, log, afas })
    console.log(`uploaded ${u.sent.length} of ${docs.items.length} document(s)${u.skipped.length ? `; ${u.skipped.length} wait for their invoice to be posted` : ""}`)
    if (u.failed) {
      process.exitCode = 1
      console.log(`stopped at ${u.failed.item.voucher} ${u.failed.item.document}: ${u.failed.error}${u.failed.unknown ? "" : ". The entries are posted and logged; run again after the fix and only the documents go."}`)
    }
    return
  }
  if (sub === "check") {
    const { readLog, logPath } = await import("./afas-post.js")
    const { compareWithAfas } = await import("./afas-check.js")
    const { afasClient } = await import("./afas-client.js")
    const end = monthEnd(opt.to)
    const { e } = refresh(dir)
    const afas = e.config.ledger?.afas || {}
    requireUnitOf(afas)
    const rows = await afasClient().rows("Profit_Transactions_Allocated", { UnitId: afas.unit }, { orderBy: ["EntryNo", "SeqNo"] })
    const r = compareWithAfas(buildJournal(e, { to: end }), afas, rows, { to: opt.to, log: readLog(logPath(e)) })
    console.log(`${e.config.name}, through ${opt.to}: ${rows.length} AFAS line(s), ${r.matched} from the ledger; ${r.differences.length} account(s) differ`)
    for (const d of r.differences) console.log(`  ${d.account}: ledger ${eur(d.ledger / 100)}, AFAS ${eur(d.afas / 100)}`)
    if (r.differences.length) console.log("a difference is either not posted yet (fm afas post shows it) or AFAS holds something else: compare the two per entry")
    if (r.outside.length) console.log(`booked in AFAS outside the ledger:\n${r.outside.map((o) => `  ${o.key}: ${eur(o.cents / 100)}`).join("\n")}`)
    if (r.note) console.log(r.note)
    const a = r.attachments
    if (a) {
      console.log(`documents of posted creditor invoices: ${a.attached} in AFAS, ${a.missing.length} missing${a.withoutDocuments.length ? `; ${a.withoutDocuments.length} invoice(s) have none in the folder` : ""}`)
      for (const m of a.missing) console.log(`  missing: ${m.voucher} ${m.document}`)
      if (a.missing.length) console.log("fm afas post --send uploads the missing ones")
    }
    if (r.differences.length || r.note || a?.missing.length) process.exitCode = 1
    return
  }
  if (sub === "map") {
    const { parseChart, proposeMapping } = await import("./afas-map.js")
    if (!file) throw new Error("give the chart export: fm afas map <dir> <chart.csv>")
    const rows = parseChart(fs.readFileSync(file, "utf8"))
    const { e } = refresh(dir)
    const j = buildJournal(e, { to: today(opt) })
    const used = [...new Set(postable(j.entries, e.config.ledger?.afas || {}).flatMap((x) => x.lines.map((l) => l.account)))].sort()
    const proposal = proposeMapping(used, j.chart, rows)
    const target = path.join(e.p.dir, "afas", "mapping-proposal.json")
    fs.mkdirSync(path.dirname(target), { recursive: true })
    const accounts = Object.fromEntries(proposal.filter((p) => p.afas).map((p) => [p.account, p.afas]))
    fs.writeFileSync(target, JSON.stringify({ accounts, open: proposal.filter((p) => !p.afas).map((p) => p.account), detail: proposal }, null, 1) + "\n")
    for (const p of proposal) console.log(`${p.account} ${p.name} -> ${p.afas ? `${p.afas} ${p.afasName} (${p.how})` : p.how}${p.sameNumber && p.afas !== p.account ? `; AFAS's ${p.account} is "${p.sameNumber}"` : ""}`)
    return console.log(`Proposal in ${target}. Check it, then copy "accounts" into entity.json "ledger.afas.accounts". Nothing in entity.json changed.`)
  }
  throw new Error(`unknown afas command ${sub}: use post, check or map`)
}

export async function main(argv) {
  const { pos, opt } = args(argv)
  const [cmd, dir, ...rest] = pos
  if (!cmd || cmd === "help" || opt.help) return console.log(HELP)
  if (cmd === "agent") return agent(dir, rest[0], opt)
  if (cmd === "afas") return afasCommand(dir, rest[0], rest[1], opt)
  if (!dir) throw new Error("give the entity folder")

  switch (cmd) {
    case "init": {
      if (!opt.name) throw new Error("--name is required")
      initEntity(dir, { name: opt.name, kvk: opt.kvk || "", btw_id: opt.btw || "", start: opt.start || "", ...(opt.lang ? { lang: opt.lang } : {}) })
      return console.log(`created ${dir}`)
    }
    case "import": {
      const e = loadEntity(dir)
      for (const f of rest) console.log(JSON.stringify(importInto(e, f)))
      return
    }
    case "classify": {
      const { classify: c } = refresh(dir)
      return console.log(JSON.stringify(c, null, 2))
    }
    case "match": {
      const { match } = refresh(dir)
      return console.log(JSON.stringify(match, null, 2))
    }
    case "report": {
      if (!opt.quarter) throw new Error("--quarter is required, e.g. 2026-Q3")
      const { e } = refresh(dir)
      const r = writeReport(e, opt.quarter, today(opt), opt.lang || e.config.lang)
      if (opt.out) fs.copyFileSync(r.file, opt.out)
      return console.log(fs.readFileSync(r.file, "utf8"))
    }
    case "journal": {
      const { e } = refresh(dir)
      const to = opt.to || today(opt)
      // From the later of the year start and the books' start.
      const from = opt.from || [`${to.slice(0, 4)}-01-01`, e.config.start || ""].sort().at(-1)
      const j = buildJournal(e, { to })
      const text = renderLedger(e, j, { from, to })
      fs.mkdirSync(e.p.reports, { recursive: true })
      fs.writeFileSync(path.join(e.p.reports, `grootboek-${to}.md`), text, "utf8")
      if (opt.afas) throw new Error("--afas is gone: fm afas post <dir> --to YYYY-MM shows what would go to AFAS, and only it posts, with its log")
      return console.log(text)
    }
    case "watch": {
      const { e } = refresh(dir)
      return console.log(JSON.stringify(watch(e, today(opt)), null, 2))
    }
    case "run":
      return console.log(JSON.stringify(runEntity(dir, today(opt)), null, 2))
    case "approve": {
      const e = loadEntity(dir)
      const rules = readRules(e.p.rules)
      for (const m of rest) {
        const hit = rules.filter((r) => r.match.toLowerCase() === m.toLowerCase())
        if (!hit.length) throw new Error(`no rule with match "${m}" in ${e.p.rules}`)
        for (const r of hit) r.status = "approved"
      }
      writeRules(e.p.rules, rules)
      const { classify: c } = refresh(dir)
      return console.log(JSON.stringify({ approved: rest, bookings_changed: c.changed }))
    }
    case "dismiss": {
      if (!rest.length) throw new Error("give the key of the message, e.g. payables:double:bank_a+bank_b")
      const e = loadEntity(dir)
      e.config.dismissed = [...new Set([...(e.config.dismissed || []), ...rest])]
      fs.writeFileSync(e.p.config, JSON.stringify(e.config, null, 2) + "\n")
      return console.log(`${e.config.name}: dismissed ${rest.join(", ")}`)
    }
    case "filed": {
      const [quarter] = rest
      quarterRange(quarter)
      if (!/^\d{4}-\d{2}-\d{2}$/.test(opt.date || "")) throw new Error("--date YYYY-MM-DD is required: the day the return was filed")
      const e = loadEntity(dir)
      e.config.filed = { ...(e.config.filed || {}), [quarter]: opt.date }
      const given = ["5a", "5b", "5c"].filter((k) => opt[k] !== undefined)
      if (given.some((k) => !/^-?\d+$/.test(String(opt[k])))) throw new Error("--5a, --5b and --5c are whole euros as on the form, e.g. --5a 1671")
      const figures = Object.fromEntries(given.map((k) => [k, Number(opt[k])]))
      if (Object.keys(figures).length) e.config.filed_figures = { ...(e.config.filed_figures || {}), [quarter]: figures }
      fs.writeFileSync(e.p.config, JSON.stringify(e.config, null, 2) + "\n")
      // The snapshot is what was filed: written once, so a second fm filed for a typo keeps it (critic, 3 Dec 2026).
      const snap = path.join(e.p.dir, "returns", `${quarter}-filed-bookings.json`)
      const kept = fs.existsSync(snap)
      if (!kept) {
        fs.mkdirSync(path.dirname(snap), { recursive: true })
        fs.writeFileSync(snap, JSON.stringify({ quarter, filed: opt.date, taken: today(opt), bookings: filedSnapshot(e.bookings, quarterRange(quarter)) }, null, 1) + "\n")
      }
      const late = !kept && today(opt) > opt.date ? ` It was taken today, after the filing date: a booking changed in between is not named. Rebuild it from the books' history if you have it.` : ""
      return console.log(`${e.config.name}: ${quarter} filed on ${opt.date}${Object.keys(figures).length ? ` (${Object.entries(figures).map(([k, v]) => `${k} ${v}`).join(", ")})` : ""}; its bookings ${kept ? "were kept before" : "are kept"} in ${path.relative(e.p.dir, snap)}.${late}`)
    }
    case "dashboard": {
      if (!opt.out) throw new Error("--out is required, e.g. --out books.html")
      writeDashboard([dir, ...rest], opt.out, today(opt))
      return console.log(`wrote ${opt.out}`)
    }
    default:
      throw new Error(`unknown command ${cmd}\n\n${HELP}`)
  }
}
