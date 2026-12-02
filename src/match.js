// Match bank lines to bookings, so every euro that moved has a document behind it.
import { claimOf, namesClaim } from "./modules/claims.js"
import { findRule } from "./rules.js"

const DAY = 86400000

function days(a, b) {
  return Math.round((Date.parse(a) - Date.parse(b)) / DAY)
}

const STOP = new Set(["via", "the", "and", "b.v", "ltd", "inc", "limited", "nld", "amsterdam", "stichting", "payments", "bv"])

function words(s) {
  return new Set(
    (s || "")
      .toLowerCase()
      .replace(/[^a-z0-9 ]/g, " ")
      .split(/\s+/)
      .filter((w) => w.length > 2 && !STOP.has(w)),
  )
}

function nameScore(a, b) {
  const x = words(a)
  const y = words(b)
  let n = 0
  for (const w of x) if (y.has(w)) n++
  return n
}

// Three passes, strictest first. A later pass only sees what the earlier ones left.
//  1. exact amount, paid 10 days before to 90 days after the document date
//  2. exact amount, paid up to 60 days before or 180 days after, and the names share a word
//     (an advance paid before the invoice was dated, or a late payment)
//  3. amount within 2% (at least 1 euro), the normal date window, and the names share a word
//     (a card payment abroad differs from the invoice by the exchange margin). Marked approximate.
const PASSES = [
  { exact: true, lo: -10, hi: 90, needName: false, quality: "exact" },
  { exact: true, lo: -60, hi: 180, needName: true, quality: "exact" },
  { exact: false, lo: -10, hi: 90, needName: true, quality: "approx" },
]

/** The bank amount a booking should produce: a cost leaves the account, a credit note comes back. */
function expectedBank(b) {
  return b.direction === "expense" ? -b.total_cents : b.total_cents
}

function amountFits(pass, bankCents, bookCents) {
  if (Math.sign(bankCents) !== Math.sign(bookCents)) return false
  const a = Math.abs(bankCents)
  const b = Math.abs(bookCents)
  if (pass.exact) return a === b
  return a !== b && Math.abs(a - b) <= Math.max(100, Math.round(b * 0.02))
}

/**
 * A bank line pays a booking when the direction fits and a pass above accepts amount, date and
 * name. Among candidates the most shared name words, then the nearest date, then the nearest
 * amount wins. Each booking is paid once.
 *
 * Sets on each bank line: match_status = matched | aggregate | ignored | attached | missing,
 * booking_id and match_quality when matched. A line with a manual_booking_id keeps it.
 *
 * A booking paid privately (`paid_by`, or on an expense claim; see modules/claims.js) is paid by
 * the claim's payout, never by a card line: a subscription's next charge has the same amount and
 * would otherwise take it, and its own missing receipt would not be counted.
 */
export function matchAll(bankLines, bookings, rules, { claimPattern } = {}) {
  const taken = new Set()
  const byId = new Map(bookings.map((b) => [b.id, b]))
  for (const l of bankLines) {
    delete l.booking_id
    delete l.match_quality
    delete l.rule
    delete l.claim
    delete l.proposed_rule
    if (l.manual_booking_id && byId.has(l.manual_booking_id)) {
      l.booking_id = l.manual_booking_id
      l.match_status = "matched"
      l.match_quality = "manual"
      taken.add(l.manual_booking_id)
    } else l.match_status = null
  }

  // Bank rules first: an own-account transfer or a payout covered by a periodic booking must
  // never take an invoice that belongs to another payment.
  for (const l of bankLines) {
    if (l.match_status) continue
    const rule = findRule(rules, `${l.counterparty} ${l.description}`, l.amount_cents < 0 ? "expense" : "income")
    if (rule?.bank === "ignore" || rule?.bank === "aggregate") {
      if (rule.status === "approved") {
        l.match_status = rule.bank === "ignore" ? "ignored" : "aggregate"
        l.rule = `rules.csv:${rule.line}`
      } else l.proposed_rule = `rules.csv:${rule.line}` // still needs a receipt until approved
    }
  }

  // A claim payout names the claim and pays its total: its documents are the claim's bookings (Bara JL-2026-001, 2 Dec 2026).
  const claims = new Map()
  for (const b of bookings) {
    const id = claimOf(b, claimPattern)
    if (id && b.direction === "expense") claims.set(id, (claims.get(id) || 0) + b.total_cents)
  }
  for (const l of bankLines) {
    if (l.match_status || l.amount_cents >= 0) continue
    const id = [...claims.keys()].find((c) => namesClaim(l.description, c) && claims.get(c) === -l.amount_cents)
    if (id) {
      l.match_status = "aggregate"
      l.claim = id
    }
  }

  for (const pass of PASSES) {
    const candidates = []
    for (const l of bankLines) {
      if (l.match_status) continue
      for (const b of bookings) {
        if (taken.has(b.id) || b.paid_by || claimOf(b, claimPattern) || !amountFits(pass, l.amount_cents, expectedBank(b))) continue
        const d = days(l.date, b.date)
        if (d < pass.lo || d > pass.hi) continue
        const name = nameScore(l.counterparty + " " + l.description, b.counterparty + " " + b.description)
        if (pass.needName && name < 1) continue
        candidates.push({ l, b, name, d: Math.abs(d), diff: Math.abs(Math.abs(l.amount_cents) - Math.abs(b.total_cents)) })
      }
    }
    candidates.sort((x, y) => y.name - x.name || x.d - y.d || x.diff - y.diff || x.l.id.localeCompare(y.l.id) || x.b.id.localeCompare(y.b.id))
    for (const c of candidates) {
      if (c.l.match_status || taken.has(c.b.id)) continue
      c.l.match_status = "matched"
      c.l.booking_id = c.b.id
      c.l.match_quality = pass.quality
      taken.add(c.b.id)
    }
  }

  for (const l of bankLines) {
    if (l.match_status) continue
    l.match_status = l.attachment_ids?.length ? "attached" : "missing"
  }

  const counts = {}
  for (const l of bankLines) counts[l.match_status] = (counts[l.match_status] || 0) + 1
  return counts
}
