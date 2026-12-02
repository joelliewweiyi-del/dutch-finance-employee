// The Dutch BTW return (aangifte omzetbelasting), computed from bookings in whole cents.
//
// btw_type says how a booking enters the return:
//   binnenland      Dutch BTW on the invoice. Sales go to 1a/1b/1c by rate, costs to 5b.
//   verlegd         Domestic reverse charge. A cost goes to 2a and the same BTW to 5b.
//                   A sale goes to 1e: the customer pays the BTW.
//   icl_verwerving  Intra-EU. A cost (service or goods from the EU) goes to 4b and 5b.
//                   A sale to an EU business goes to 3b.
//   import          A cost from outside the EU (often a reverse-charged service) goes to 4a and 5b.
//   export          A sale outside the EU, or not taxed in NL, goes to 1e.
//   vrijgesteld     Exempt. On no box: "Leveringen ... die onder een vrijstelling vallen, hoeft u niet
//                   aan te geven" (Toelichting btw-aangifte 2026, 1e). A cost has no BTW effect either.
//   buitenlandse_btw  A cost abroad that charged foreign VAT (French hotel, Danish taxi).
//                   That VAT is never deductible in the Dutch return. No effect.
//   niet_aftrekbaar  Dutch BTW on the invoice that may not be deducted: an invoice not in the
//                   company's name, food and drink in a restaurant. A cost only. No effect.
//   geen            Outside the scope of BTW: salary, tax payment, own-account transfer. No effect.
import { formatEUR, percentOf, sum } from "./money.js"

export const RUBRIEKEN = {
  "1a": "Leveringen/diensten belast met hoog tarief",
  "1b": "Leveringen/diensten belast met laag tarief",
  "1c": "Leveringen/diensten belast met overige tarieven, behalve 0%",
  "1e": "Leveringen/diensten belast met 0% of niet bij u belast",
  "2a": "Leveringen/diensten waarbij de omzetbelasting naar u is verlegd",
  "3b": "Leveringen naar of diensten in landen binnen de EU",
  "4a": "Leveringen/diensten uit landen buiten de EU",
  "4b": "Leveringen/diensten uit landen binnen de EU",
}

export const BTW_TYPES = ["binnenland", "verlegd", "icl_verwerving", "import", "export", "vrijgesteld", "buitenlandse_btw", "niet_aftrekbaar", "geen"]

export function quarterRange(q) {
  const m = String(q).match(/^(\d{4})-Q([1-4])$/)
  if (!m) throw new Error(`quarter must look like 2026-Q3, got ${q}`)
  const y = Number(m[1])
  const n = Number(m[2])
  const from = `${y}-${String((n - 1) * 3 + 1).padStart(2, "0")}-01`
  const lastMonth = n * 3
  const lastDay = new Date(Date.UTC(y, lastMonth, 0)).getUTCDate()
  const to = `${y}-${String(lastMonth).padStart(2, "0")}-${lastDay}`
  // The return is due one month after the quarter ends.
  const dueMonth = lastMonth + 1
  const due = new Date(Date.UTC(y, dueMonth, 0))
  return { from, to, due: due.toISOString().slice(0, 10) }
}

/** True for a calendar date written YYYY-MM-DD; 2026-00-15 and 2026-02-30 are not. */
function realDate(d) {
  const m = typeof d === "string" && /^(\d{4})-(\d{2})-(\d{2})$/.exec(d)
  if (!m) return false
  const t = new Date(Date.UTC(+m[1], +m[2] - 1, +m[3]))
  return t.getUTCFullYear() === +m[1] && t.getUTCMonth() === +m[2] - 1 && t.getUTCDate() === +m[3]
}

/** The Dutch rate a document's own amounts imply (21 or 9), or 0 when they fit neither. */
function impliedRate(b) {
  if (!b.base_cents || !b.vat_cents) return 0
  const r = (100 * b.vat_cents) / b.base_cents
  for (const known of [21, 9]) if (Math.abs(r - known) <= 0.5) return known
  return 0
}

export function selfAssessed(b) {
  // Reverse charge: the BTW on the document is usually zero, so it is computed at the rate.
  return b.vat_cents || percentOf(b.base_cents, b.vat_rate || 21)
}

/**
 * Compute the return for bookings dated from..to (inclusive, YYYY-MM-DD).
 * Returns per-rubriek omzet and BTW in cents, 5a, 5b, 5c, and every issue that keeps it a draft.
 * `bank` (matched bank lines) and `pending` (rows waiting in review) show what the bookings cannot:
 * pass them, or a quarter with unbooked sales can look final.
 */
export function computeReturn(bookings, { from, to }, { bank = [], pending = [] } = {}) {
  const inPeriod = bookings.filter((b) => b.date >= from && b.date <= to)
  // Each rubriek keeps its lines with the amounts as they count in the return, so the report can
  // show self-assessed BTW (2a, 4a, 4b) per line instead of the zero printed on the invoice.
  const r = Object.fromEntries(Object.keys(RUBRIEKEN).map((k) => [k, { omzet: 0, btw: 0, ids: [], lines: [] }]))
  const v5b = { btw: 0, ids: [] }
  const issues = []
  const put = (code, b, omzet, btw) => {
    r[code].omzet += omzet
    r[code].btw += btw
    r[code].ids.push(b.id)
    r[code].lines.push({ id: b.id, omzet, btw })
  }

  for (const b of inPeriod) {
    const label = `${b.date} ${b.counterparty} ${b.invoice_number || b.description}`.trim()
    if (!b.btw_type) {
      issues.push({ kind: "unclassified", id: b.id, text: `${label}: no BTW type yet` })
      continue
    }
    if (!BTW_TYPES.includes(b.btw_type)) {
      issues.push({ kind: "bad_type", id: b.id, text: `${label}: unknown BTW type ${b.btw_type}` })
      continue
    }
    for (const w of b.warnings || []) issues.push({ kind: "import_warning", id: b.id, text: `${label}: ${w}` })
    if (b.status === "proposed") issues.push({ kind: "proposed", id: b.id, text: `${label}: BTW type ${b.btw_type} is proposed, not approved` })
    else if (b.status !== "approved") issues.push({ kind: "not_approved", id: b.id, text: `${label}: status ${b.status || "empty"}, not approved` })
    if ((b.currency || "EUR") !== "EUR") issues.push({ kind: "currency", id: b.id, text: `${label}: amount is in ${b.currency}, not EUR` })
    if (Math.abs(b.base_cents + b.vat_cents - b.total_cents) > 1)
      issues.push({ kind: "sum", id: b.id, text: `${label}: excl + BTW does not equal the total` })

    if (b.direction === "income") {
      switch (b.btw_type) {
        case "binnenland": {
          // A sale with BTW but no rate takes its rate from the document; BTW is never dropped.
          const rate = b.vat_rate || impliedRate(b)
          const implied = impliedRate(b)
          if (b.vat_rate && implied && implied !== b.vat_rate)
            issues.push({ kind: "rate", id: b.id, text: `${label}: rate ${b.vat_rate}% but the amounts imply ${implied}%` })
          if (b.vat_rate && b.vat_cents && b.base_cents && !implied && [21, 9].includes(b.vat_rate))
            issues.push({ kind: "rate", id: b.id, text: `${label}: rate ${b.vat_rate}% but the amounts fit neither 21% nor 9%` })
          // Within 0.5 points is not close enough: 214 on 1.000 at 21% is a misread. Rounding per
          // invoice line can move the BTW by about a cent per 100 euros, no more.
          if (rate && b.vat_cents && b.base_cents && [21, 9].includes(rate) && Math.abs(b.vat_cents - percentOf(b.base_cents, rate)) > Math.max(1, Math.ceil(Math.abs(b.base_cents) / 10000)))
            issues.push({ kind: "rate", id: b.id, text: `${label}: BTW ${formatEUR(b.vat_cents)} is not ${rate}% of ${formatEUR(b.base_cents)} (that is ${formatEUR(percentOf(b.base_cents, rate))})` })
          if (b.vat_rate && !b.vat_cents && b.base_cents)
            issues.push({ kind: "rate", id: b.id, text: `${label}: rate ${b.vat_rate}% but the invoice shows no BTW` })
          if (b.vat_cents && !rate) {
            issues.push({ kind: "rate", id: b.id, text: `${label}: BTW ${b.vat_cents} cents but the rate is unclear` })
            put("1c", b, b.base_cents, b.vat_cents)
          } else if (rate === 21) put("1a", b, b.base_cents, b.vat_cents)
          else if (rate === 9) put("1b", b, b.base_cents, b.vat_cents)
          else if (rate > 0) put("1c", b, b.base_cents, b.vat_cents)
          else put("1e", b, b.base_cents, 0)
          break
        }
        case "icl_verwerving":
        case "verlegd":
        case "export":
        case "vrijgesteld":
          if (b.vat_cents)
            issues.push({ kind: "vat_on_exempt", id: b.id, text: `${label}: a ${b.btw_type} sale shows BTW ${b.vat_cents} cents; that BTW would not reach the return` })
          if (b.btw_type !== "vrijgesteld") put(b.btw_type === "icl_verwerving" ? "3b" : "1e", b, b.base_cents, 0)
          break
        case "import":
        case "buitenlandse_btw":
        case "niet_aftrekbaar":
          issues.push({ kind: "bad_type", id: b.id, text: `${label}: ${b.btw_type} is a cost type, not a sale` })
          break
        case "geen":
          break
      }
    } else {
      // A cost whose amounts imply the other Dutch rate was misread or misclassified. A receipt
      // with mixed rates (9% and 21%) fits neither and is fine: its BTW is deducted as shown.
      const implied = impliedRate(b)
      if (b.vat_rate && implied && implied !== b.vat_rate && ["binnenland", "verlegd", "import", "icl_verwerving"].includes(b.btw_type))
        issues.push({ kind: "rate", id: b.id, text: `${label}: rate ${b.vat_rate}% but the amounts imply ${implied}%` })
      switch (b.btw_type) {
        case "verlegd": {
          const t = selfAssessed(b)
          put("2a", b, b.base_cents, t)
          v5b.btw += t
          v5b.ids.push(b.id)
          break
        }
        case "icl_verwerving":
        case "import": {
          const t = selfAssessed(b)
          put(b.btw_type === "import" ? "4a" : "4b", b, b.base_cents, t)
          v5b.btw += t
          v5b.ids.push(b.id)
          break
        }
        case "buitenlandse_btw":
        case "niet_aftrekbaar":
          break
        case "export":
          issues.push({ kind: "bad_type", id: b.id, text: `${label}: export is a sales type, not a cost` })
          break
        case "geen":
        case "vrijgesteld":
          if (b.vat_cents) issues.push({ kind: "vat_on_exempt", id: b.id, text: `${label}: marked ${b.btw_type} but shows BTW` })
          break
        default:
          v5b.btw += b.vat_cents
          if (b.vat_cents) v5b.ids.push(b.id)
      }
      // documents_missing is set by the command line: listed files that are not in the folder.
      const gone = new Set(b.documents_missing || [])
      if (!(b.documents || []).some((d) => !gone.has(d)))
        issues.push({
          kind: "no_document",
          id: b.id,
          text: b.documents?.length ? `${label}: document not found: ${b.documents.join(", ")}` : `${label}: no invoice or receipt attached`,
        })
    }
  }

  // Money that came in with no booking behind it may be a sale the return would miss.
  for (const l of bank)
    if (l.date >= from && l.date <= to && l.amount_cents > 0 && l.match_status === "missing")
      issues.push({ kind: "unbooked_income", id: l.id, text: `${l.date} ${l.counterparty}: ${formatEUR(l.amount_cents)} came in, but no sales invoice is booked for it. Book the invoice, or give it a rule with bank "ignore" if it is no sale (own transfer, loan, refund)` })
  // A document the model read is not in the ledger until a person approves it. No clear date: it could be in any quarter.
  for (const p of pending)
    if (!realDate(p.date) || (p.date >= from && p.date <= to))
      issues.push({ kind: "pending_review", id: p.document, text: `${p.date || "no date"} ${p.document}: read by the model, waiting for your check in inbox/review` })

  // Money that went out with no document booked does not make the return wrong, so it does not block,
  // but its BTW is given away: every place that shows how far the quarter is counts it.
  const noDoc = bank.filter((l) => l.date >= from && l.date <= to && l.amount_cents < 0 && (l.match_status === "missing" || l.match_status === "attached"))

  const v5a = sum(["1a", "1b", "1c", "2a", "4a", "4b"], (k) => r[k].btw)
  return {
    from,
    to,
    rubrieken: r,
    "5a": v5a,
    "5b": v5b.btw,
    "5b_ids": v5b.ids,
    "5c": v5a - v5b.btw,
    bookings: inPeriod.length,
    issues,
    no_document: { count: noDoc.length, cents: noDoc.reduce((s, l) => s - l.amount_cents, 0), ids: noDoc.map((l) => l.id) },
    final: issues.length === 0,
  }
}
