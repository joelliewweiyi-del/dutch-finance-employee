// The daily run of the finance agent over a books folder. Safe to run by hand: a repeated run
// changes nothing.
//
//   1. fetch new bank transactions (Qonto), when a key is stored
//   2. per company: import the inbox, classify, match, write the reports (fm run)
//   3. the model: read new documents, propose rules for unknown counterparties
//   4. per company again, with the new rules; then the watch list
//   5. the dashboard for all companies
//   6. always: one runlog line, the outbox when there is something to say, a notification,
//      and a commit when "commit" is on
//
// It never moves money, sends an invoice, files a return or approves its own work.
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import crypto from "node:crypto"
import { spawnSync } from "node:child_process"
import { runEntity, writeDashboard } from "../cli.js"
import { readRules } from "../rules.js"
import { loadBooks } from "./config.js"
import { makeModel, tiersFor } from "./model.js"
import { readNewDocuments } from "./read.js"
import { proposeRules } from "./propose.js"
import { fetchQonto } from "./fetch.js"
import { routeIntake } from "./intake.js"
import { makeGate } from "./gate.js"
import { readSecret as defaultReadSecret } from "./secrets.js"
import { writeOutbox, desktopNotify, headline } from "./notify.js"
import { loadPlugins } from "./plugins.js"

const pad = (n) => String(n).padStart(2, "0")
export const localDate = (d = new Date()) => `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`
const localTime = (d = new Date()) => `${pad(d.getHours())}:${pad(d.getMinutes())}`

/** The lock for a books folder: one per physical folder, whatever path or letter case leads to it. */
export function lockPath(dir) {
  let real = fs.realpathSync.native(dir)
  if (process.platform === "win32") real = real.toLowerCase()
  return path.join(os.tmpdir(), `fm-agent-${crypto.createHash("sha1").update(real).digest("hex").slice(0, 12)}.lock`)
}

const readOwner = (file) => {
  try {
    return fs.readFileSync(file, "utf8").trim()
  } catch {
    return null
  }
}

function alive(pid) {
  if (!/^\d+$/.test(pid || "")) return false
  try {
    process.kill(Number(pid), 0)
    return true
  } catch (err) {
    return err.code === "EPERM"
  }
}

/** Create `file` holding our id in one step: written aside, then hard-linked, which fails when it exists. */
function createWithId(file, id) {
  const tmp = `${file}.${process.pid}.${crypto.randomBytes(4).toString("hex")}`
  fs.writeFileSync(tmp, id)
  try {
    fs.linkSync(tmp, file)
    return true
  } catch (err) {
    if (err.code === "EEXIST") return false
    throw err
  } finally {
    fs.rmSync(tmp, { force: true })
  }
}

/**
 * One run at a time per books folder. The lock holds the owner's process id and is never empty.
 * A dead owner's lock is cleared by one run only: it must first take a second lock ("reclaim"),
 * then check the owner again. Release removes the lock only while it is still ours.
 */
export function takeLock(dir) {
  const lock = lockPath(dir)
  const id = `${process.pid}`
  if (!createWithId(lock, id)) {
    const owner = readOwner(lock)
    if (owner === null || alive(owner)) return null
    const reclaim = `${lock}.reclaim`
    if (!createWithId(reclaim, id)) {
      // A reclaim left by a crash is cleared after a minute; this run still steps aside.
      try {
        if (Date.now() - fs.statSync(reclaim).mtimeMs > 60000) fs.rmSync(reclaim, { force: true })
      } catch {}
      return null
    }
    try {
      if (readOwner(lock) === owner) fs.rmSync(lock, { force: true })
      if (!createWithId(lock, id)) return null
    } finally {
      fs.rmSync(reclaim, { force: true })
    }
  }
  return () => {
    if (readOwner(lock) === id) fs.rmSync(lock, { force: true })
  }
}

/** Days since the last line in the runlog, or null. */
function lastRunGap(runlog, today) {
  if (!fs.existsSync(runlog)) return null
  const dates = fs.readFileSync(runlog, "utf8").split(/\r?\n/).map((l) => l.match(/^\| (\d{4}-\d{2}-\d{2})/)?.[1]).filter(Boolean)
  if (!dates.length) return null
  const last = dates[dates.length - 1]
  return { last, days: Math.round((Date.parse(today) - Date.parse(last)) / 86400000) }
}

/**
 * Run the agent over a books folder. Options: today, noModel, noCommit, readSecret, fetchImpl
 * (the last two for tests). Returns { status, messages, errors, summary }.
 */
export async function runAgent(dir, opts = {}) {
  const books = loadBooks(dir)
  const { config } = books
  const today = opts.today || localDate()
  const readSecret = opts.readSecret || defaultReadSecret
  const release = takeLock(books.dir)
  if (!release) return { status: "busy", messages: [], errors: [], summary: ["another run is busy"] }

  const errors = []
  const messages = []
  const summary = []
  // A configured step that did not run. The run is then "degraded", never "ok": a quiet day and a
  // missing source must not look the same in the runlog (I-379: 46 runs said ok with no Gmail).
  const skipped = []
  let plugins = []
  let pluginModules = []
  const ctx = { books: books.dir, config, entities: books.entities, today, readSecret }
  const name = (d) => path.basename(d)
  try {
    const loaded = await loadPlugins(books)
    plugins = loaded.plugins
    errors.push(...loaded.errors)
    // Modules from plugins run next to the built-in ones, for every company.
    pluginModules = plugins.flatMap((p) => p.modules || [])
    const gap = lastRunGap(books.runlog, today)
    if (gap && gap.days > 2) messages.push(`The last run was ${gap.days} days ago (${gap.last}). Was the computer off?`)

    for (const p of plugins.filter((x) => x.beforeRun)) {
      try {
        await p.beforeRun(ctx)
      } catch (err) {
        errors.push(`plugin ${p.name}: ${err.message}`)
      }
    }

    // ---- 1. bank transactions ----
    if (config.steps.fetch) {
      let credentials = null
      try {
        credentials = readSecret(config.sources.qonto.secret)
      } catch (err) {
        errors.push(`qonto key: ${err.message}`)
      }
      let missingQonto = false
      for (const d of books.entities) {
        try {
          const q = await fetchQonto(d, { credentials, daysBack: config.sources.qonto.days_back, today, fetchImpl: opts.fetchImpl })
          if (q.skipped === "no Qonto API key stored") missingQonto = true
          const n = q.attachments?.saved?.length
          if (q.fetched !== undefined) summary.push(`${q.entity}: fetched ${q.fetched} Qonto transactions${n ? `, ${n} attachment(s)` : ""}`)
          for (const err of q.attachments?.errors || []) errors.push(`${name(d)} qonto attachment: ${err}`)
        } catch (err) {
          errors.push(`${name(d)} qonto: ${err.message}`)
        }
      }
      if (missingQonto) {
        const secret = config.sources.qonto.secret
        const prefix = secret.toUpperCase().replace(/[^A-Z0-9]/g, "_")
        skipped.push("bank fetch: no Qonto key")
        messages.push(`Qonto key "${secret}" is not stored on this computer, so no bank lines were fetched. Store it as environment variables ${prefix}_USER and ${prefix}_SECRET`)
      }
    }

    // The model, when there is one: used by intake, reading and rule proposals.
    let model = null
    try {
      model = opts.noModel ? null : makeModel(config.models, plugins)
    } catch (err) {
      errors.push(`model: ${err.message}`)
    }
    // The gate checks what the model read. Without it, rows are read once.
    let gate = null
    if (model) {
      try {
        if (config.gate.provider === "jev" && !plugins.some((p) => p.gate)) {
          const credentials = readSecret(config.gate.secret)
          if (credentials?.secret) gate = makeGate(config.gate, plugins, () => credentials)
          else {
            skipped.push("second check: no gate key")
            messages.push(`Gate key "${config.gate.secret}" is not stored on this computer, so documents are read once without a second check`)
          }
        } else gate = makeGate(config.gate, plugins, readSecret)
      } catch (err) {
        errors.push(`gate: ${err.message}`)
      }
    }

    // ---- 1b. the intake folder: each document to its company ----
    if (config.steps.intake) {
      try {
        const r = routeIntake(books, { model, tiers: tiersFor(config.models) })
        if (r.routed.length) summary.push(`intake: ${r.routed.map((x) => `${x.file} -> ${x.company} (${x.by})`).join(", ")}`)
        if (r.left.length) messages.push(`intake: ${r.left.length} document(s) could not be placed; move each to the right company's documents folder: ${r.left.map((x) => `${x.file} (${x.reason})`).join("; ")}`)
      } catch (err) {
        errors.push(`intake: ${err.message}`)
      }
    }

    // ---- 2. import and match (code) ----
    for (const d of books.entities) {
      try {
        runEntity(d, today, { extra: pluginModules })
      } catch (err) {
        errors.push(`${name(d)} run: ${err.message}`)
      }
    }

    // ---- 3. the model: read new documents, propose rules ----
    if (model) {
      const use = { model, tiers: tiersFor(config.models), today, gate }
      for (const d of books.entities) {
        if (config.steps.read) {
          try {
            const r = await readNewDocuments(d, use)
            if (r.read) summary.push(`${r.entity}: model read ${r.read} document(s)`)
            for (const x of r.errors) errors.push(`read ${r.entity}: ${x}`)
            for (const x of r.parked) messages.push(`${r.entity}: ${x.document} could not be read (${x.error}) and is no longer retried. Read it yourself and add it, or delete the file`)
          } catch (err) {
            errors.push(`${name(d)} read: ${err.message}`)
          }
        }
        if (config.steps.propose) {
          try {
            const r = proposeRules(d, use)
            if (r.proposed) messages.push(`${r.entity}: the model proposed ${r.proposed} new rule(s); approve them in rules.csv`)
          } catch (err) {
            errors.push(`${name(d)} propose: ${err.message}`)
          }
        }
      }
    }

    // ---- 4. second pass with the new rules, then the watch list ----
    const infoDay = new Date(`${today}T12:00:00`).getDay() === config.info_day
    for (const d of books.entities) {
      try {
        const r = runEntity(d, today, { extra: pluginModules })
        for (const m of r.messages) if (m.level === "act" || infoDay) messages.push(m.text)
        for (const i of r.imported) if (i.error) errors.push(`${name(d)} import ${i.file}: ${i.error}`)
        for (const m of r.modules) if (m.error) errors.push(`${name(d)} module ${m.name}: ${m.error}`)
        const review = path.join(d, "inbox", "review")
        const waiting = fs.existsSync(review) ? fs.readdirSync(review).filter((f) => f.endsWith(".csv")).length : 0
        if (waiting) messages.push(`${r.entity}: ${waiting} file(s) of bookings read by the model wait for your check in inbox/review`)
        const proposed = readRules(path.join(d, "rules.csv")).filter((x) => x.status === "proposed").length
        const open = r.reports.map((x) => `${x.quarter}: ${x.open} open${x.no_document ? `, ${x.no_document} paid without a document` : ""}`).join(", ")
        summary.push(`${r.entity}: ${r.bank_lines} bank lines, ${r.bookings} bookings, ${proposed} proposed rules; ${open}`)
      } catch (err) {
        errors.push(`${name(d)} run: ${err.message}`)
      }
    }

    // ---- 5. one page for all companies ----
    if (config.steps.dashboard && books.entities.length) {
      try {
        writeDashboard(books.entities, books.dashboard, today)
      } catch (err) {
        errors.push(`dashboard: ${err.message}`)
      }
    }
  } catch (err) {
    errors.push(`run: ${err.message}`)
  }

  // ---- 6. always: plugins, runlog, outbox, notification, commit ----
  const status = () => (errors.length ? `ERROR (${errors.length})` : skipped.length ? `degraded (${skipped.join(", ")})` : "ok")
  const result = { status: status(), messages, errors, summary, skipped }
  for (const p of plugins.filter((x) => x.afterRun)) {
    try {
      await p.afterRun(ctx, result)
    } catch (err) {
      errors.push(`plugin ${p.name}: ${err.message}`)
    }
  }
  result.status = status()
  try {
    // The outbox first, then the notifications that point at it. A notification that fails
    // afterwards is added to the outbox, so the file always holds every error.
    if (messages.length || errors.length) {
      result.outbox = writeOutbox(books.outbox, { today, time: localTime(), errors, messages })
      const late = []
      if (config.notify.includes("desktop") && !opts.quiet && !desktopNotify("Bookkeeping", headline(result))) late.push("the desktop notification failed")
      for (const p of plugins.filter((x) => x.notify)) {
        try {
          await p.notify(headline(result), result)
        } catch (err) {
          late.push(`plugin ${p.name} notify: ${err.message}`)
        }
      }
      if (late.length) {
        errors.push(...late)
        writeOutbox(books.outbox, { today, time: localTime(), errors: late, messages: [] })
      }
    }
    result.status = status()
    if (!fs.existsSync(books.runlog)) fs.writeFileSync(books.runlog, "# Run log\n\n| Date | Time | Result | Messages | Summary |\n|---|---|---|---|---|\n", "utf8")
    const cell = summary.join("; ").replace(/\|/g, "/").replace(/[\r\n]+/g, " ")
    fs.appendFileSync(books.runlog, `| ${today} | ${localTime()} | ${result.status} | ${messages.length} | ${cell} |\n`, "utf8")
    if (config.commit && !opts.noCommit) {
      const failed = commitBooks(books.dir, `run ${today} (${result.status})`)
      if (failed) {
        // The commit is gone, so this note stays in the working tree for the next run to commit.
        errors.push(failed)
        writeOutbox(books.outbox, { today, time: localTime(), errors: [failed], messages: [] })
        result.status = status()
      }
    }
  } finally {
    release()
  }
  return result
}

/** git add, then commit when anything changed. Returns an error line, or null. */
export function commitBooks(dir, message, run = spawnSync) {
  const git = (...a) => run("git", ["-C", dir, ...a], { encoding: "utf8" })
  const why = (r) => (r.error ? r.error.message : (r.stderr || r.stdout || `exit ${r.status}`).trim().split("\n")[0])
  const add = git("add", "-A")
  if (add.error || add.status !== 0) return `commit: git add failed: ${why(add)}`
  const staged = git("diff", "--cached", "--quiet")
  if (staged.status === 0) return null
  if (staged.error || staged.status !== 1) return `commit: git diff failed: ${why(staged)}`
  const commit = git("commit", "-q", "-m", message)
  if (commit.error || commit.status !== 0) return `commit: git commit failed: ${why(commit)}`
  return null
}
