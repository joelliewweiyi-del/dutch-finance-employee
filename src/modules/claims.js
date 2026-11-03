// Expense claims: business costs a person paid privately, gathered into a claim and paid back.
//
// A booking is on a claim when its `claim` column is set, or when its note starts with a claim
// id that matches `claim_pattern` in the module settings (for books kept before the column
// existed, e.g. "^(EX-\\d{4}-\\d{3})"). A booking with `paid_by` and no claim is waiting to be
// claimed. A claim is paid when a bank debit names the claim id and pays its total to the cent.
import { eur, table, md, days } from "./util.js"

/** True when a bank description names this claim id as a whole word: CLAIM-1 is not CLAIM-10. */
export function namesClaim(description, id) {
  const esc = id.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")
  return new RegExp(`(^|[^A-Z0-9])${esc}([^A-Z0-9]|$)`, "i").test(description || "")
}

/** The bank debits that pay out a claim, and what is still owed on it. */
export function claimPayout(bank, id, total) {
  const payouts = bank.filter((l) => l.amount_cents < 0 && namesClaim(l.description, id))
  const paid = payouts.reduce((t, l) => t - l.amount_cents, 0)
  return { payouts, paid, owed: Math.max(0, total - paid) }
}

/** The claim id of a booking, or "". */
export function claimOf(b, pattern) {
  if (b.claim) return b.claim
  if (!pattern || !b.note) return ""
  return b.note.match(new RegExp(pattern))?.[1] || ""
}

export default {
  name: "claims",
  title: "Expense claims",
  run(e, today, { coveredUntil, settings }) {
    const name = e.config.name
    const claims = new Map()
    const waiting = []
    const candidates = []
    const firstBank = e.bank.reduce((first, l) => !first || l.date < first ? l.date : first, "")
    const linked = new Set(e.bank.map((l) => l.booking_id))
    for (const b of e.bookings) {
      if (b.direction !== "expense") continue
      const id = claimOf(b, settings.claim_pattern)
      if (id) {
        if (!claims.has(id)) claims.set(id, { id, lines: [], total_cents: 0, paid_by: b.paid_by || "" })
        const c = claims.get(id)
        c.lines.push(b)
        c.total_cents += b.total_cents
      } else if (b.paid_by) waiting.push(b)
      else if (b.documents?.length && firstBank && b.date >= firstBank && coveredUntil && days(b.date, coveredUntil) >= 7 && !linked.has(b.id)) candidates.push(b)
    }
    const messages = []
    for (const c of claims.values()) {
      // The payout: debits whose description names the claim. Together they must pay its total.
      const { payouts, paid, owed } = claimPayout(e.bank, c.id, c.total_cents)
      c.payouts = payouts
      c.paid_cents = paid
      c.owed_cents = owed
      c.first = c.lines.reduce((m, b) => (!m || b.date < m ? b.date : m), "")
      if (!payouts.length) c.status = coveredUntil ? `not paid by ${coveredUntil}` : "no bank data"
      else if (paid === c.total_cents) c.status = `paid ${payouts.map((l) => l.date).join(", ")}`
      else {
        c.status = `paid ${eur(paid)} of ${eur(c.total_cents)}`
        messages.push({ level: "act", key: `claims:mismatch:${c.id}:${paid}`, text: `${name}: claim ${c.id} is ${eur(c.total_cents)}, but ${eur(paid)} was paid out (${payouts.map((l) => l.date).join(", ")}). ${owed ? `${eur(owed)} is still owed` : "Check the lines or the transfer"}` })
      }
    }
    const open = [...claims.values()].filter((c) => c.owed_cents > 0)
    const waitingTotal = waiting.reduce((t, b) => t + b.total_cents, 0)
    if (waiting.length) {
      const who = [...new Set(waiting.map((b) => b.paid_by))].join(", ")
      messages.push({ level: "info", key: `claims:waiting:${waiting.length}:${waitingTotal}`, text: `${name}: ${waiting.length} cost(s) paid privately by ${who} wait for a claim, together ${eur(waitingTotal)}` })
    }
    const candidatesTotal = candidates.reduce((t, b) => t + b.total_cents, 0)
    if (candidates.length) messages.push({ level: "info", key: `claims:candidates:${candidates.length}:${candidatesTotal}`, text: `${name}: ${candidates.length} cost(s) with a document were not found in the bank, together ${eur(candidatesTotal)}. Paid privately?` })
    const list = [...claims.values()].sort((a, b) => (a.id < b.id ? -1 : 1))
    const markdown = [
      `# Expense claims, ${md(name)}`,
      "",
      list.length ? table(["Claim", "Lines", "Total", "Status"], list.map((c) => [c.id, c.lines.length, eur(c.total_cents), c.status])) : "No claims yet.",
      "",
      ...(waiting.length
        ? ["## Waiting for a claim", "", `Costs paid privately and not yet on a claim. Give them a claim id in the \`claim\` column of the bookings, then pay the total with that id in the transfer description.`, "",
           table(["Date", "Paid by", "Counterparty", "Description", "Amount"], waiting.map((b) => [b.date, b.paid_by, b.counterparty, b.description, eur(b.total_cents)])), "", `Together **${eur(waitingTotal)}**.`]
        : []),
      ...(candidates.length
        ? ["", "## Not found in the bank", "", "These costs have a document but no bank payment. If you paid them privately, set `paid_by` so they go on a claim.", "",
           table(["Date", "Counterparty", "Description", "Amount", "Document"], candidates.map((b) => [b.date, b.counterparty, b.description, eur(b.total_cents), (b.documents || []).join(", ")])), "", `Together **${eur(candidatesTotal)}**.`]
        : []),
      ...list.flatMap((c) => ["", `## ${md(c.id)}`, "", table(["Date", "Counterparty", "Description", "Amount"], c.lines.sort((a, b) => (a.date < b.date ? -1 : 1)).map((b) => [b.date, b.counterparty, b.description, eur(b.total_cents)])), "", `Total **${eur(c.total_cents)}**. ${c.status}.`]),
    ].join("\n")
    return {
      messages,
      markdown,
      data: { claims: list.map(({ id, total_cents, paid_cents, owed_cents, status, lines }) => ({ id, total_cents, paid_cents, owed_cents, status, lines: lines.length })), open_cents: open.reduce((t, c) => t + c.owed_cents, 0), waiting_cents: waitingTotal, candidates_cents: candidatesTotal },
    }
  },
}
