// The rules file is the bookkeeper's memory: one line per counterparty, readable and editable.
// Columns: match,direction,btw_type,vat_rate,bank,category,status,note
//   match      text found in the counterparty (case-insensitive), or /regex/
//   direction  income, expense or any
//   btw_type   see btw.js; empty when the rule only says how to treat bank lines
//   bank       match (each bank line needs its own document), aggregate (covered by a periodic
//              booking, e.g. card-terminal payouts), ignore (no document: own transfers, tax, salary)
//   status     approved or proposed. Only a person sets approved.
import fs from "node:fs"
import { BTW_TYPES } from "./btw.js"

const COLS = ["match", "direction", "btw_type", "vat_rate", "bank", "category", "status", "note"]

function splitLine(line) {
  const out = []
  let cur = ""
  let q = false
  for (let i = 0; i < line.length; i++) {
    const c = line[i]
    if (q) {
      if (c === '"' && line[i + 1] === '"') { cur += '"'; i++ } else if (c === '"') q = false
      else cur += c
    } else if (c === '"') q = true
    else if (c === ",") { out.push(cur); cur = "" } else cur += c
  }
  out.push(cur)
  return out.map((x) => x.trim())
}

function quote(v) {
  const s = String(v ?? "")
  return /[",\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s
}

export function readRules(file) {
  if (!fs.existsSync(file)) return []
  const lines = fs.readFileSync(file, "utf8").split(/\r?\n/).filter((l) => l.trim() !== "" && !l.startsWith("#"))
  if (lines.length === 0) return []
  const head = splitLine(lines[0])
  return lines.slice(1).map((l, i) => {
    const r = Object.fromEntries(splitLine(l).map((v, j) => [head[j], v]))
    if (!r.match) throw new Error(`${file} line ${i + 2}: match is empty`)
    if (r.btw_type && !BTW_TYPES.includes(r.btw_type)) throw new Error(`${file} line ${i + 2}: unknown btw_type ${r.btw_type}`)
    if (r.bank && !["match", "aggregate", "ignore"].includes(r.bank)) throw new Error(`${file} line ${i + 2}: bank must be match, aggregate or ignore`)
    return { ...r, direction: r.direction || "any", status: r.status || "proposed", line: i + 2 }
  })
}

export function writeRules(file, rules) {
  // readRules reads one rule per line, so a line break inside a field would become a new rule.
  for (const r of rules) for (const c of COLS) if (/[\r\n]/.test(String(r[c] ?? ""))) throw new Error(`rule "${String(r.match).slice(0, 40)}": ${c} contains a line break`)
  const text = [COLS.join(","), ...rules.map((r) => COLS.map((c) => quote(r[c])).join(","))].join("\n") + "\n"
  fs.writeFileSync(file, text, "utf8")
}

function hits(rule, text) {
  if (!text) return false
  if (rule.match.startsWith("/") && rule.match.lastIndexOf("/") > 0) {
    const end = rule.match.lastIndexOf("/")
    return new RegExp(rule.match.slice(1, end), rule.match.slice(end + 1) || "i").test(text)
  }
  return text.toLowerCase().includes(rule.match.toLowerCase())
}

/** First rule that fits. Approved rules win over proposed ones. */
export function findRule(rules, text, direction, { needBtw = false } = {}) {
  const fits = rules.filter(
    (r) => (r.direction === "any" || r.direction === direction) && (!needBtw || r.btw_type) && hits(r, text),
  )
  return fits.find((r) => r.status === "approved") || fits[0] || null
}

/**
 * Give every booking without a BTW type one from the rules. A booking set by an approved rule is
 * approved; by a proposed rule it stays proposed. Approved bookings are never touched.
 * Returns the counterparties no rule knows, for a person or the model to propose.
 */
export function classify(bookings, rules) {
  let changed = 0
  const unknown = new Map()
  for (const b of bookings) {
    if (b.status === "approved" && b.btw_type) continue
    const rule = findRule(rules, b.counterparty, b.direction, { needBtw: true })
    if (!rule) {
      if (!b.btw_type) {
        b.status = "unclassified"
        const k = `${b.direction}|${b.counterparty}`
        const u = unknown.get(k) || { direction: b.direction, counterparty: b.counterparty, examples: [] }
        if (u.examples.length < 3) u.examples.push(`${b.date} ${b.description} ${b.total_cents}c vat ${b.vat_cents}c`)
        unknown.set(k, u)
      }
      continue
    }
    const before = JSON.stringify([b.btw_type, b.status, b.vat_rate])
    b.btw_type = rule.btw_type
    if (!b.vat_rate || b.rate_from_rule) {
      if (rule.vat_rate) {
        b.vat_rate = Number(rule.vat_rate)
        b.rate_from_rule = true
      } else if (b.rate_from_rule) {
        b.vat_rate = null
        delete b.rate_from_rule
      }
    }
    b.status = rule.status === "approved" ? "approved" : "proposed"
    b.rule = `rules.csv:${rule.line}`
    if (JSON.stringify([b.btw_type, b.status, b.vat_rate]) !== before) changed++
  }
  return { changed, unknown: [...unknown.values()] }
}
