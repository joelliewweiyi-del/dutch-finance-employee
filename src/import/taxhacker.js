// Bookings from a TaxHacker database dump (pg_dump plain format). TaxHacker stores one row per
// document; the Dutch fields live in the `extra` JSON: vat, vat_rate, btw_type, total_excl_btw.
import { centsFromNumber } from "../money.js"

function unescapeCopy(v) {
  if (v === "\\N") return null
  return v.replace(/\\(.)/g, (_, c) => ({ t: "\t", n: "\n", r: "\r", b: "\b", f: "\f", v: "\v", "\\": "\\" })[c] ?? c)
}

export function readCopyTable(sql, table) {
  const start = sql.indexOf(`COPY public.${table} (`)
  if (start < 0) throw new Error(`table ${table} not in dump`)
  const headerEnd = sql.indexOf("\n", start)
  const cols = sql.slice(sql.indexOf("(", start) + 1, sql.indexOf(")", start)).split(",").map((c) => c.trim())
  const end = sql.indexOf("\n\\.", headerEnd)
  const body = sql.slice(headerEnd + 1, end)
  if (body.trim() === "") return []
  return body.split("\n").map((line) => {
    const vals = line.split("\t").map(unescapeCopy)
    return Object.fromEntries(cols.map((c, i) => [c, vals[i]]))
  })
}

// TaxHacker reads these fields with parseFloat, so "145.00 DKK" counts as 145. Do the same,
// and keep a warning so the odd value is visible in the report.
function lenientCents(v, warnings, field) {
  if (v === null || v === undefined || v === "") return 0
  if (typeof v === "number") return centsFromNumber(v)
  const f = parseFloat(String(v))
  if (String(v).trim() !== String(f) && !/^-?\d+(\.\d+)?$/.test(String(v).trim())) warnings.push(`${field} was "${v}"`)
  return Number.isNaN(f) ? 0 : centsFromNumber(f)
}

export function looksLikeTaxhackerDump(text) {
  return text.includes("COPY public.transactions (") && text.includes("PostgreSQL database dump")
}

/** Map TaxHacker transactions to bookings. Imported rows count as approved: they were filed. */
export function parseTaxhackerDump(sql, { status = "approved" } = {}) {
  return readCopyTable(sql, "transactions").map((t) => {
    const extra = t.extra ? JSON.parse(t.extra) : {}
    const total = Number(t.total || 0)
    const warnings = []
    const vat = lenientCents(extra.vat, warnings, "vat")
    const excl = lenientCents(extra.total_excl_btw, warnings, "total_excl_btw")
    const files = t.files ? JSON.parse(t.files) : []
    return {
      id: `th_${t.id}`,
      date: (t.issued_at || "").slice(0, 10),
      direction: t.type === "income" ? "income" : "expense",
      counterparty: t.merchant || "",
      description: t.name || "",
      invoice_number: extra.invoice_number || "",
      currency: t.currency_code || "EUR",
      total_cents: total,
      vat_cents: vat,
      base_cents: excl || total - vat,
      vat_rate: Number(extra.vat_rate) || 0,
      btw_type: extra.btw_type || "binnenland",
      category: t.category_code || "",
      documents: files.map((f) => `taxhacker:${f}`),
      status,
      source: "taxhacker",
      ...(warnings.length ? { warnings } : {}),
    }
  })
}
