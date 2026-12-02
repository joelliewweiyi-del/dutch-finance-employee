// Checks on a booking the model proposes, against the books it would join. Code only, no model.
//
// Three mistakes a careful reader still makes:
// - the receipt is already booked (by hand, or by another tool), so its BTW would count twice;
// - a date such as 6/7/26 is read the wrong way round;
// - the buyer's name is taken for the supplier's, so the booking names the company itself.
// The bank answers the first two: it shows which payments happened, and on which day.
import { days, eur, partyKey } from "../modules/util.js"

/** The first word of a counterparty: "GROOTHANDEL" and "Groothandel Noord BV AMSTERDAM" are one party. */
export const partyWord = (name) => partyKey(name).split(" ")[0] || ""
export const sameParty = (a, b) => !!partyWord(a) && partyWord(a) === partyWord(b)

/** The date with day and month swapped, or null when that is no other valid date. */
export function swapped(date) {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(date || "")
  if (!m || m[2] === m[3] || Number(m[3]) > 12) return null
  return `${m[1]}-${m[3]}-${m[2]}`
}

const near = (a, b, n) => Math.abs(days(a, b)) <= n

const LEGAL = /\b(b\.?\s?v\.?|n\.?\s?v\.?|v\.?o\.?f\.?|holding)\b/gi
const words = (s) => String(s || "").toLowerCase().replace(LEGAL, " ").replace(/[^a-z0-9]+/g, " ").trim()

// Labels a reader copies along with the buyer's name: "Ontvanger Zonnehuis B.V", "Bill to: Zonnehuis".
const BUYER = /^(ontvanger|aan|klant|debiteur|factuuradres|to|bill to|billed to|invoice to|customer|buyer) /
// ... and a contact person after it: "ZONNEHUIS T.a.v. Finance", "Zonnehuis attn. Finance".
const ATTN = / (t a v|attn|attention|c o) .*$/

/**
 * True when a counterparty is the company itself, in any spelling of its legal form or behind a
 * buyer label. "Zonnehuis Catering B.V." is another company.
 */
export function namesItself(counterparty, company) {
  const core = words(company)
  return core.length >= 4 && words(counterparty).replace(BUYER, "").replace(ATTN, "") === core
}

/**
 * Bookings already in the ledger that look like this one: same party and total within 3 days, or
 * the same invoice number. Looser than the duplicates module on purpose: here a false alarm costs
 * a person one look, a missed duplicate costs a wrong return.
 */
export function findDuplicates(p, bookings, around = p.date) {
  return bookings.filter(
    (b) =>
      b.direction === p.direction &&
      sameParty(b.counterparty, p.counterparty) &&
      ((b.total_cents === p.total_cents && near(b.date, around, 3)) || (!!p.invoice_number && b.invoice_number === p.invoice_number)),
  )
}

/** Bank lines that could pay this booking: same amount and party, within `n` days. */
const payments = (p, bank, around, n) =>
  bank.filter((l) => Math.abs(l.amount_cents) === p.total_cents && (l.amount_cents < 0) === (p.direction === "expense") && sameParty(l.counterparty, p.counterparty) && near(l.date, around, n))

/**
 * Problems with a proposed booking `p` ({date, direction, counterparty, invoice_number, total_cents}),
 * checked against the ledger's bookings, the bank, and the rows still waiting in review (`pending`),
 * as short texts for the review note. Empty when the books raise no doubt.
 */
export function crossCheck(p, { bookings = [], bank = [], pending = [] } = {}) {
  const out = []
  if (!p.date || !p.total_cents) return out
  const dup = findDuplicates(p, bookings)
  for (const b of dup.slice(0, 2)) out.push(`possibly booked already: ${b.date} ${b.counterparty} ${eur(b.total_cents)} (${b.id}); approving would count its BTW twice`)
  // An invoice and its receipt arrive as two documents for one payment.
  for (const b of findDuplicates(p, pending).slice(0, 2)) out.push(`same payment as ${b.document}, which also waits in review: approve one of the two and reject the other`)
  const other = swapped(p.date)
  if (!other) return out
  // The date read the other way round: believe it only when the bank paid near that day and not near the date as read.
  const paidThere = payments(p, bank, other, 3)
  if (paidThere.length && !payments(p, bank, p.date, 7).length) {
    out.push(`the date may read the other way round: the bank paid ${eur(p.total_cents)} on ${paidThere[0].date}, which fits ${other}`)
    if (!dup.length) for (const b of findDuplicates(p, bookings, other).slice(0, 2)) out.push(`read as ${other}, it is possibly booked already: ${b.date} ${b.counterparty} ${eur(b.total_cents)} (${b.id})`)
  }
  return out
}
