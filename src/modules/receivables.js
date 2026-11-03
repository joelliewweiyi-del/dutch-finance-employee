// Receivables: who still owes the company money, and a reminder for each late invoice.
// The reminders are drafts in the report. The agent never sends them; a person does.
// The daily message about a late invoice comes from the watch list (../watch.js).
import { days, eur, table, isPaid, md } from "./util.js"

/** A short, polite reminder in Dutch or English (entity.json "language": "nl" | "en"). */
export function reminderText(company, b, lateDays, language = "nl") {
  if (language === "en")
    return `Dear ${b.counterparty},\n\nOur invoice ${b.invoice_number || ""} of ${eur(b.total_cents)}, due on ${b.due_date}, is ${lateDays} days past due. Could you let us know when it will be paid? If you have already paid it, please ignore this message.\n\nKind regards,\n${company}`
  return `Beste ${b.counterparty},\n\nOnze factuur ${b.invoice_number || ""} van ${eur(b.total_cents)}, met vervaldatum ${b.due_date}, staat ${lateDays} dagen open. Wanneer kunnen we de betaling verwachten? Heeft u al betaald, dan kunt u dit bericht negeren.\n\nMet vriendelijke groet,\n${company}`
}

export default {
  name: "receivables",
  title: "Receivables",
  run(e, today, { coveredUntil }) {
    // Before the first bank line nobody can tell paid from unpaid, so those sales are left out.
    const bankFrom = e.bank.reduce((m, l) => (!m || l.date < m ? l.date : m), "")
    const unpaid = e.bookings.filter((b) => b.direction === "income" && b.total_cents > 0 && !isPaid(e.bank, b))
    // Issued before the bank data: it may have been paid before the data starts.
    const before = unpaid.filter((b) => !bankFrom || b.date < bankFrom)
    // How late, as far as the bank data reaches: a payment after the data stops is not seen.
    const asOf = coveredUntil && coveredUntil < today ? coveredUntil : today
    const open = unpaid
      .filter((b) => !before.includes(b))
      .map((b) => ({ ...b, late_days: b.due_date ? days(b.due_date, asOf) : null }))
      .sort((a, b) => (b.late_days ?? -1e9) - (a.late_days ?? -1e9))
    // Only call an invoice late when the bank data reaches past its due date.
    const late = open.filter((b) => b.late_days > 0 && coveredUntil >= b.due_date)
    const total = open.reduce((t, b) => t + b.total_cents, 0)
    const markdown = [
      `# Receivables, ${md(e.config.name)}`,
      "",
      open.length ? `${open.length} invoice(s) not yet paid, together **${eur(total)}**. Bank data up to ${coveredUntil || "(none)"}.` : "No open sales invoices in the period with bank data.",
      before.length ? `
${before.length} sale(s) from before the bank data (${bankFrom || "none yet"}) are not judged: ${eur(before.reduce((t, b) => t + b.total_cents, 0))}.` : "",
      "",
      table(["Invoice", "Customer", "Amount", "Due", "Status"], open.map((b) => [b.invoice_number || b.description, b.counterparty, eur(b.total_cents), b.due_date || "", b.late_days > 0 && coveredUntil >= b.due_date ? `not paid ${b.late_days} days after due (bank data to ${coveredUntil})` : b.due_date && coveredUntil < b.due_date ? "not yet due" : "no bank data past due date"])),
      ...(late.length ? ["", "## Draft reminders", "", "Drafts only. Check them, then send them yourself.", ""] : []),
      ...late.flatMap((b) => [`### ${md(b.counterparty)}, ${md(b.invoice_number || b.description)}`, "", "```", reminderText(e.config.name, b, b.late_days, e.config.language).replace(/`/g, "'"), "```", ""]),
    ].join("\n")
    return { messages: [], markdown, data: { open_cents: total, late_cents: late.reduce((t, b) => t + b.total_cents, 0), open } }
  },
}
