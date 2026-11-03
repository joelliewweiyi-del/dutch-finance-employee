// Small helpers shared by the modules.
import { formatEUR } from "../money.js"

export const DAY = 86400000
export const days = (a, b) => Math.round((Date.parse(b) - Date.parse(a)) / DAY)
export const addDays = (d, n) => new Date(Date.parse(d) + n * DAY).toISOString().slice(0, 10)
export const eur = formatEUR

/**
 * A counterparty as a grouping key: lower case, letters only, the first two words. Card lines
 * carry a city and a country after the name ("Albert Heijn 1234 AMSTERDAM NLD"); this drops them.
 */
export function partyKey(name) {
  const words = String(name || "").toLowerCase().replace(/[^a-z\s]/g, " ").split(/\s+/).filter(Boolean)
  return words.slice(0, 2).join(" ")
}

/** A clean display name: the counterparty as first seen, without trailing card noise. */
export function partyName(name) {
  return String(name || "").replace(/\s+(AMSTERDAM|NLD|NL|IRL|USA|GBR)\b.*$/i, "").trim() || String(name || "")
}

export function median(list) {
  if (!list.length) return 0
  const s = [...list].sort((a, b) => a - b)
  const m = Math.floor(s.length / 2)
  return s.length % 2 ? s[m] : Math.round((s[m - 1] + s[m]) / 2)
}

/**
 * Text from a document or a bank line, safe inside markdown: no HTML, no line breaks, no fences.
 * Counterparties and descriptions come from outside and are never trusted.
 */
export function md(text) {
  return String(text ?? "").replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/`/g, "'").replace(/[\r\n]+/g, " ")
}

/** A markdown table. `rows` are arrays of cells; a cell is text. */
export function table(head, rows) {
  if (!rows.length) return ""
  const esc = (c) => md(c).replace(/\|/g, "/")
  return [`| ${head.join(" | ")} |`, `|${head.map(() => "---").join("|")}|`, ...rows.map((r) => `| ${r.map(esc).join(" | ")} |`)].join("\n")
}

/** True when a bank line is paid against this booking. */
export const isPaid = (bank, booking) => bank.some((l) => l.booking_id === booking.id)
