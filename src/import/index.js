// Recognise a file by its content and turn it into bank lines or bookings.
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { spawnSync } from "node:child_process"
import { looksLikeIngCsv, parseIngCsv, looksLikeIngPdfText, parseIngPdfText, ingPdfCoverage } from "./ing.js"
import { looksLikeBookingsCsv, parseBookingsCsv } from "./bookings-csv.js"
import { looksLikeQontoJson, parseQontoTransactions } from "./qonto.js"
import { looksLikeTaxhackerDump, parseTaxhackerDump } from "./taxhacker.js"

/** Text of a PDF through pdf-inspector (npm @firecrawl/pdf-inspector). Throws if it reads nothing. */
export function pdfText(file) {
  const out = path.join(os.tmpdir(), `fm-${process.pid}-${Date.now()}.md`)
  // On Windows the npm shim is a .cmd file, which only runs through the shell; quote the paths.
  const win = process.platform === "win32"
  const q = (s) => (win ? `"${s}"` : s)
  const r = spawnSync("pdf-inspector", [q(file), "-o", q(out)], { shell: win, encoding: "utf8" })
  if (r.error || !fs.existsSync(out)) throw new Error(`pdf-inspector could not read ${file}: ${r.error?.message || r.stderr}`)
  const text = fs.readFileSync(out, "utf8")
  fs.rmSync(out, { force: true })
  if (text.trim().length < 50) throw new Error(`pdf-inspector read almost nothing from ${file}; it may be a scan`)
  return text
}

/**
 * Returns { kind: "bank" | "bookings" | "document", records, format }.
 * A PDF that is not a bank statement is a document (an invoice or receipt) to be booked.
 */
export function importFile(file) {
  const ext = path.extname(file).toLowerCase()
  if (ext === ".pdf") {
    let text
    try {
      text = pdfText(file)
    } catch (err) {
      // A scan, or no pdf-inspector: keep it as a document for a person or the model to read.
      // A file named like an ING statement is refused instead, so a statement is never filed away unread.
      if (/NL\d\dINGB\d{10}/i.test(path.basename(file))) throw err
      return { kind: "document", format: "pdf", records: [], note: `text not read: ${err.message}` }
    }
    if (looksLikeIngPdfText(text)) return { kind: "bank", format: "ing-pdf", records: parseIngPdfText(text), coverage: ingPdfCoverage(text) }
    return { kind: "document", format: "pdf", records: [] }
  }
  if ([".jpg", ".jpeg", ".png"].includes(ext)) return { kind: "document", format: ext.slice(1), records: [] }
  const text = fs.readFileSync(file, "utf8")
  // Most specific first: a database dump can contain statement text in its columns.
  if (looksLikeTaxhackerDump(text)) return { kind: "bookings", format: "taxhacker", records: parseTaxhackerDump(text) }
  if (looksLikeIngCsv(text)) return { kind: "bank", format: "ing-csv", records: parseIngCsv(text) }
  if (looksLikeBookingsCsv(text)) return { kind: "bookings", format: "bookings-csv", records: parseBookingsCsv(text) }
  if (looksLikeQontoJson(text)) {
    const d = JSON.parse(text)
    const coverage = d.covered_until && d.iban ? { account: d.iban, until: d.covered_until } : null
    const balance = d.balance && d.iban ? { account: d.iban, ...d.balance } : null
    return { kind: "bank", format: "qonto", records: parseQontoTransactions(d), coverage, balance }
  }
  if (looksLikeIngPdfText(text)) return { kind: "bank", format: "ing-pdf", records: parseIngPdfText(text), coverage: ingPdfCoverage(text) }
  throw new Error(`unknown file format: ${file}`)
}
