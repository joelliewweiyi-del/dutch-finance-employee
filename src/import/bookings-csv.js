// Bookings typed or generated as a CSV: one row per invoice or receipt.
// Columns: date,direction,counterparty,description,invoice_number,total,vat,vat_rate,btw_type,document,due_date,status
// `total` includes BTW. `vat` is the BTW on the document. Leave btw_type empty to let the rules decide.
import { parseAmount } from "../money.js"
import { stableId } from "../store.js"

function splitLine(line, sep) {
  const out = []
  let cur = ""
  let q = false
  for (let i = 0; i < line.length; i++) {
    const c = line[i]
    if (q) {
      if (c === '"' && line[i + 1] === '"') { cur += '"'; i++ } else if (c === '"') q = false
      else cur += c
    } else if (c === '"') q = true
    else if (c === sep) { out.push(cur); cur = "" } else cur += c
  }
  out.push(cur)
  return out.map((x) => x.trim())
}

export function looksLikeBookingsCsv(text) {
  const head = text.split(/\r?\n/)[0].toLowerCase()
  return head.includes("direction") && head.includes("counterparty") && head.includes("total")
}

export function parseBookingsCsv(text) {
  const rows = text.replace(/^﻿/, "").split(/\r?\n/).filter((l) => l.trim() !== "" && !l.startsWith("#"))
  const sep = rows[0].includes(";") ? ";" : ","
  const head = splitLine(rows[0], sep).map((h) => h.toLowerCase())
  const need = ["date", "direction", "counterparty", "total"]
  for (const n of need) if (!head.includes(n)) throw new Error(`bookings CSV: column ${n} missing`)
  const seen = new Map()
  return rows.slice(1).map((r, i) => {
    const c = Object.fromEntries(splitLine(r, sep).map((v, j) => [head[j], v]))
    if (!/^\d{4}-\d{2}-\d{2}$/.test(c.date)) throw new Error(`bookings CSV row ${i + 2}: date must be YYYY-MM-DD`)
    if (!["income", "expense"].includes(c.direction)) throw new Error(`bookings CSV row ${i + 2}: direction must be income or expense`)
    const total = parseAmount(c.total)
    const vat = c.vat ? parseAmount(c.vat) : 0
    return {
      id: (() => {
        // An id column wins: two identical receipts from separate files stay two bookings.
        if (c.id) return stableId("bk", "ref", c.id)
        // The document tells two equal receipts apart; the occurrence number covers rows without one.
        const key = [c.date, c.direction, c.counterparty, c.invoice_number || c.description, total, c.document || ""].join("|")
        const n = (seen.get(key) || 0) + 1
        seen.set(key, n)
        return stableId("bk", c.date, c.direction, c.counterparty, c.invoice_number || c.description, total, c.document || "", n)
      })(),
      date: c.date,
      direction: c.direction,
      counterparty: c.counterparty,
      description: c.description || "",
      invoice_number: c.invoice_number || "",
      currency: "EUR",
      total_cents: total,
      vat_cents: vat,
      base_cents: total - vat,
      vat_rate: c.vat_rate ? Number(c.vat_rate.replace(",", ".")) : 0,
      btw_type: c.btw_type || "",
      category: c.category || "",
      documents: c.document ? c.document.split("|") : [],
      due_date: c.due_date || "",
      status: c.status || (c.btw_type ? "approved" : "unclassified"),
      source: "csv",
      ...(c.note ? { note: c.note } : {}),
      // Paid privately by this person, to be claimed back; and the claim it is on (see modules/claims.js).
      ...(c.paid_by ? { paid_by: c.paid_by } : {}),
      ...(c.claim ? { claim: c.claim } : {}),
    }
  })
}
