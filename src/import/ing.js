// ING business account statements: the CSV export and the PDF statement.
// Both produce the same bank lines with the same ids, so importing both never double books.
import { parseAmount, sum, formatEUR } from "../money.js"
import { stableId } from "../store.js"

const NAME_STOPS = [
  " IBAN:", " Description:", " Card sequence no.:", " Factuurnr.", " Reference:", " Date/time:",
  " Value date:", " Omschrijving:", " Kenmerk:", " Datum/Tijd:", " Pasvolgnr:", " Valutadatum:",
]

function token(text, key) {
  const re = new RegExp(key.replace(/[.*+?^${}()|[\]\\/]/g, "\\$&") + "\\s*:?\\s*(\\S+(?: \\d\\d:\\d\\d(?::\\d\\d)?)?)")
  const m = text.match(re)
  return m ? m[1] : ""
}

// A bank line is identified by account, date, amount and its position among lines with the
// same date and amount. The description is left out on purpose: the CSV and the PDF format it
// differently, and the PDF reader can cut a long one short. Both exports list a day in the same
// order, so the position is stable.
//
// ING lists the newest line first. The position is counted from the oldest line of the day, so a
// later export that adds a newer payment of the same amount gives the new one the next number
// instead of taking over the old one's id. `seq` is the line's place within its account and day,
// counted from the day's first line, so every export of that day gives the same number.
function withIds(lines) {
  const seen = new Map()
  const perDay = new Map()
  const out = new Array(lines.length)
  for (let i = lines.length - 1; i >= 0; i--) {
    const l = lines[i]
    const key = [l.account, l.date, l.amount_cents].join("|")
    const n = (seen.get(key) || 0) + 1
    seen.set(key, n)
    const day = `${l.account}|${l.date}`
    const seq = perDay.get(day) || 0
    perDay.set(day, seq + 1)
    out[i] = { id: stableId("bank", l.account, l.date, l.amount_cents, n), ...l, seq }
  }
  return out
}

// ---------------- CSV ----------------

function splitCsvLine(line, sep) {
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
  return out
}

const CSV_COLUMNS = {
  date: ["Date", "Datum"],
  name: ["Name / Description", "Naam / Omschrijving"],
  account: ["Account", "Rekening"],
  counterparty: ["Counterparty", "Tegenrekening"],
  code: ["Code"],
  dc: ["Debit/credit", "Af Bij"],
  amount: ["Amount (EUR)", "Bedrag (EUR)"],
  type: ["Transaction type", "Mutatiesoort"],
  notes: ["Notifications", "Mededelingen"],
  balance: ["Resulting balance", "Saldo na mutatie"],
}

export function looksLikeIngCsv(text) {
  const head = text.slice(0, 400)
  return /"?(Date|Datum)"?;"?(Name \/ Description|Naam \/ Omschrijving)"?/.test(head)
}

export function parseIngCsv(text) {
  const rows = text.replace(/^\uFEFF/, "").split(/\r?\n/).filter((l) => l.trim() !== "")
  const header = splitCsvLine(rows[0], ";")
  const col = {}
  for (const [k, names] of Object.entries(CSV_COLUMNS)) {
    col[k] = header.findIndex((h) => names.includes(h.trim()))
    if (col[k] < 0 && k !== "balance") throw new Error(`ING CSV: column missing for ${k}`)
  }
  const lines = rows.slice(1).map((r, i) => {
    const c = splitCsvLine(r, ";")
    const d = c[col.date]
    if (!/^\d{8}$/.test(d)) throw new Error(`ING CSV row ${i + 2}: bad date ${d}`)
    const dc = c[col.dc].trim().toLowerCase()
    const debit = dc === "debit" || dc === "af"
    if (!debit && dc !== "credit" && dc !== "bij") throw new Error(`ING CSV row ${i + 2}: bad debit/credit ${dc}`)
    const amt = parseAmount(c[col.amount])
    return {
      account: c[col.account].trim(),
      date: `${d.slice(0, 4)}-${d.slice(4, 6)}-${d.slice(6, 8)}`,
      amount_cents: debit ? -Math.abs(amt) : Math.abs(amt),
      counterparty: c[col.name].trim(),
      counterparty_iban: c[col.counterparty].trim(),
      type: c[col.type].trim(),
      description: c[col.notes].trim(),
      balance_after_cents: col.balance >= 0 && c[col.balance] ? parseAmount(c[col.balance]) : null,
      source: "ing-csv",
    }
  })
  return withIds(lines)
}

// ---------------- PDF (as markdown text from pdf-inspector) ----------------

function parseEnAmount(s) {
  // The English PDF uses "," for thousands and "." for decimals.
  return parseAmount(s.replace(/,/g, ""))
}

export function looksLikeIngPdfText(text) {
  // The statement title is the first thing pdf-inspector writes.
  return /^\s*#?\s*(Statement business account|Afschrift zakelijke rekening)/.test(text.slice(0, 200)) && /INGB/.test(text)
}

/** The account and the last day of the period printed on an ING statement PDF, or null. */
export function ingPdfCoverage(text) {
  const acc = text.match(/NL\d\d ?INGB ?\d{4} ?\d{4} ?\d\d/)
  const p = text.match(/Period \*\*\d{2}\/\d{2}\/\d{4} till (\d{2})\/(\d{2})\/(\d{4})\*\*/)
  return acc && p ? { account: acc[0].replace(/ /g, ""), until: `${p[3]}-${p[2]}-${p[1]}` } : null
}

/**
 * Parse the markdown that pdf-inspector makes of an ING statement PDF. Checks that the lines
 * add up to the totals printed on the statement and throws if they do not, so a page that was
 * read wrong can never slip into the ledger.
 */
export function parseIngPdfText(text) {
  const acc = text.match(/NL\d\d ?INGB ?\d{4} ?\d{4} ?\d\d/)
  if (!acc) throw new Error("ING PDF: account number not found")
  const account = acc[0].replace(/ /g, "")
  const tot = text.match(
    /Opening balance \(EUR\) Total in \(EUR\) \*\*(-?[\d,.]+) (-?[\d,.]+)\*\* Closing balance \(EUR\) Total out \(EUR\) \*\*(-?[\d,.]+) (-?[\d,.]+)\*\*/,
  )
  if (!tot)
    throw new Error(/Afschrift zakelijke rekening/.test(text.slice(0, 200))
      ? "ING PDF: the Dutch statement layout is not supported yet. Download the statement in English, or import the CSV."
      : "ING PDF: totals block not found")
  const [opening, totalIn, closing, totalOut] = tot.slice(1, 5).map(parseEnAmount)

  const lines = []
  for (const raw of text.split(/\r?\n/)) {
    if (!/^\|\d{2}\/\d{2}\/\d{4}\|/.test(raw)) continue
    const cells = raw.replace(/^\||\|$/g, "").split("|")
    const [dd, mm, yyyy] = cells[0].split("/")
    const amountCell = cells[cells.length - 1].trim()
    if (!/^[+-][\d,]+\.\d{2}$/.test(amountCell)) throw new Error(`ING PDF: bad amount in row: ${raw}`)
    const description = cells[1].trim()
    const type = cells.slice(2, -1).map((c) => c.trim()).join(" | ")
    let cut = description.length
    for (const s of NAME_STOPS) {
      const i = description.indexOf(s)
      if (i > 0 && i < cut) cut = i
    }
    lines.push({
      account,
      date: `${yyyy}-${mm}-${dd}`,
      amount_cents: parseEnAmount(amountCell),
      counterparty: description.slice(0, cut).trim(),
      counterparty_iban: token(description, "IBAN"),
      type,
      description,
      balance_after_cents: null,
      source: "ing-pdf",
    })
  }

  const inSum = sum(lines.filter((l) => l.amount_cents > 0), (l) => l.amount_cents)
  const outSum = -sum(lines.filter((l) => l.amount_cents < 0), (l) => l.amount_cents)
  const problems = []
  if (inSum !== totalIn) problems.push(`lines in ${formatEUR(inSum)} vs statement ${formatEUR(totalIn)}`)
  if (outSum !== totalOut) problems.push(`lines out ${formatEUR(outSum)} vs statement ${formatEUR(totalOut)}`)
  if (opening + totalIn - totalOut !== closing) problems.push("opening + in - out does not equal closing")
  if (problems.length) throw new Error("ING PDF does not add up: " + problems.join("; "))
  const out = withIds(lines)
  // The statement prints no balance per line, but its closing balance is the balance after the
  // last transaction: the latest date, and within it the highest seq (seq counts up in time).
  // Only that line gets a balance; the order of lines within a day is not certain enough for more.
  const last = out.reduce((m, l) => (!m || l.date > m.date || (l.date === m.date && l.seq > m.seq) ? l : m), null)
  if (last) last.balance_after_cents = closing
  return out
}
