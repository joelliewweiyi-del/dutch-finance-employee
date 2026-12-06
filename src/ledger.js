// The double-entry ledger from the books, for a package such as AFAS (./afas.js); docs/ledger.md. Every entry balances; its BTW agrees with computeReturn.
import { computeReturn, quarterRange, selfAssessed } from "./btw.js"
import { claimOf } from "./modules/claims.js"
import { findRule } from "./rules.js"
import fs from "node:fs"
import path from "node:path"
import { formatEUR } from "./money.js"
import { toForm } from "./form.js"

/** The default chart, numbered the usual Dutch way. An entity can add or rename accounts in entity.json "ledger.accounts". */
export const CHART = {
  "0210": { name: "Inventaris en computers", kind: "asset" },
  "0219": { name: "Afschrijving inventaris", kind: "asset" },
  "1100": { name: "Bank", kind: "asset" },
  "1300": { name: "Debiteuren", kind: "asset" },
  "1520": { name: "Voorbelasting", kind: "asset" },
  "1500": { name: "Btw af te dragen", kind: "liability" },
  "1510": { name: "Btw verlegd af te dragen", kind: "liability" },
  "1550": { name: "Btw-afdracht", kind: "liability" },
  "1600": { name: "Crediteuren", kind: "liability" },
  "1700": { name: "Te betalen declaraties", kind: "liability" },
  "1900": { name: "Vraagposten", kind: "liability" },
  "4000": { name: "Software en abonnementen", kind: "cost" },
  "4010": { name: "Rekenkracht en hosting", kind: "cost" },
  "4020": { name: "Telefoon en internet", kind: "cost" },
  "4100": { name: "Huisvesting", kind: "cost" },
  "4200": { name: "Reis- en verblijfkosten", kind: "cost" },
  "4300": { name: "Marketing", kind: "cost" },
  "4310": { name: "Representatie", kind: "cost" },
  "4400": { name: "Advies en notaris", kind: "cost" },
  "4410": { name: "Administratie", kind: "cost" },
  "4500": { name: "Bankkosten", kind: "cost" },
  "4600": { name: "Belastingen", kind: "cost" },
  "4700": { name: "Uitbesteed werk", kind: "cost" },
  "4800": { name: "Afschrijvingen", kind: "cost" },
  "4900": { name: "Koersverschillen", kind: "cost" },
  "4910": { name: "Afrondingsverschillen btw", kind: "cost" },
  "4999": { name: "Overige kosten", kind: "cost" },
  "7000": { name: "Inkopen", kind: "cost" },
  "8000": { name: "Omzet", kind: "revenue" },
  "0500": { name: "Geplaatst kapitaal", kind: "equity" },
  "0510": { name: "Agio", kind: "equity" },
  "0590": { name: "Overige reserves", kind: "equity" },
}

/** rules.csv categories to accounts. An entity adds its own in entity.json "ledger.categories". */
export const CATEGORIES = {
  software: "4000", compute: "4010", hosting: "4010", huisvesting: "4100", reis: "4200", marketing: "4300",
  advies: "4400", notaris: "4400", bankkosten: "4500", belastingen: "4600", koersverschil: "4900",
  omzet: "8000", inventaris: "0210", representatie: "4310", administratie: "4410", uitbesteed_werk: "4700",
  inkopen: "7000", overig: "4999", overige: "4999", telecom: "4020", btw: "1550",
}

const REVERSE = new Set(["verlegd", "icl_verwerving", "import"])
const DEPRECIATION_MONTHS = 36
const TAX_OFFICE = /belastingdienst/i

const daysBetween = (a, b) => Math.round((Date.parse(b) - Date.parse(a)) / 86400000)
const monthEnd = (ym) => {
  const [y, m] = ym.split("-").map(Number)
  return new Date(Date.UTC(y, m, 0)).toISOString().slice(0, 10)
}
const nextMonth = (ym) => {
  const [y, m] = ym.split("-").map(Number)
  return m === 12 ? `${y + 1}-01` : `${y}-${String(m + 1).padStart(2, "0")}`
}

/** A line: positive cents are a debit, negative a credit. */
const line = (account, cents, extra = {}) => ({ account, cents, ...extra })

/**
 * Every journal entry up to `to` (YYYY-MM-DD): { id, date, journal, source, description, invoice, lines }.
 * journal is inkoop, verkoop, bank or memoriaal. Returns { entries, flags, chart }.
 */
export function buildJournal(e, { to }) {
  const settings = e.config.ledger || {}
  const chart = { ...CHART, ...(settings.accounts || {}) }
  const categories = { ...CATEGORIES, ...(settings.categories || {}) }
  const claimPattern = e.config.modules?.claims?.claim_pattern
  const flags = []
  const flagOnce = new Set()
  const flag = (key, text) => {
    if (flagOnce.has(key)) return
    flagOnce.add(key)
    flags.push({ key, text })
  }
  const ibans = (e.config.accounts || []).map((a) => (typeof a === "string" ? a : a.iban)).filter(Boolean)
  const bankAccount = (iban) => {
    const i = ibans.indexOf(iban)
    if (i >= 0) return String(1100 + i)
    chart["1199"] ??= { name: "Bank, rekening niet in entity.json", kind: "asset" }
    flag(`iban:${iban}`, `Bank lines of ${iban}, which is not in entity.json "accounts": on 1199. Add the account.`)
    return "1199"
  }
  for (const [i, iban] of ibans.entries()) if (i > 0) chart[String(1100 + i)] ??= { name: `Bank ${iban}`, kind: "asset" }

  const accountFor = (b) => {
    const category = b.category || findRule(e.rules, b.counterparty, b.direction)?.category || ""
    const acc = categories[category.toLowerCase()]
    // Below 450 euro excluding BTW an item is a cost, not a fixed asset.
    if (acc === "0210" && (b.base_cents ?? b.total_cents - (b.vat_cents || 0)) < 45000) {
      flag(`small:${b.id}`, `${b.date} ${b.counterparty} ${formatEUR(b.total_cents)}: inventaris below 450 euro excluding BTW, so a cost on 4999, not a fixed asset.`)
      return "4999"
    }
    if (acc && chart[acc]) return acc
    if (b.direction === "income") return "8000"
    flag(`category:${b.counterparty}`, `${b.counterparty}: no category${category ? ` "${category}" in the chart` : ""}, so its costs are on 4999 Overige kosten. Give it one in rules.csv.`)
    return "4999"
  }

  const entries = []
  const byId = new Map(e.bookings.map((b) => [b.id, b]))
  const assets = []

  for (const b of e.bookings) {
    if (!b.date || b.date > to) continue
    const vat = b.vat_cents || 0
    const total = b.total_cents
    const acc = accountFor(b)
    const btw = `${b.btw_type || "?"}${b.vat_rate ? b.vat_rate : ""}`
    const lines = []
    if (b.direction === "expense") {
      if (!b.btw_type) flag(`type:${b.id}`, `${b.date} ${b.counterparty} ${formatEUR(total)}: no BTW type, so no BTW is deducted, here or in the return, until it has one.`)
      // Reverse charge: the BTW is owed and deducted at once (selfAssessed, as in the return); what the supplier charged stays in the cost.
      if (REVERSE.has(b.btw_type)) {
        const t = selfAssessed(b)
        lines.push(line(acc, total, { btw }), line("1520", t, { btw }), line("1510", -t, { btw }))
      } else if (b.btw_type === "binnenland") lines.push(line(acc, total - vat, { btw }), ...(vat ? [line("1520", vat, { btw })] : []))
      else lines.push(line(acc, total, { btw }))
      const claim = b.paid_by || claimOf(b, claimPattern)
      lines.push(line(claim ? "1700" : "1600", -total))
      if (acc === "0210") assets.push({ b, cost: total - (b.btw_type === "binnenland" ? vat : 0) })
    } else {
      const out = b.btw_type === "binnenland" ? vat : 0
      if (!b.btw_type) flag(`type:${b.id}`, `${b.date} ${b.counterparty} ${formatEUR(total)}: a sale with no BTW type, so no BTW is owed on it, here or in the return, until it has one.`)
      lines.push(line("1300", total), line(acc, -(total - out), { btw }), ...(out ? [line("1500", -out, { btw })] : []))
    }
    entries.push({ id: b.id, date: b.date, journal: b.direction === "expense" ? "inkoop" : "verkoop", source: b.id, description: `${b.counterparty}${b.description ? `: ${b.description}` : ""}`, invoice: b.invoice_number || "", documents: b.documents || [], lines })
  }

  for (const l of e.bank) {
    if (!l.date || l.date > to) continue
    const bank = bankAccount(l.account)
    const a = l.amount_cents
    const lines = [line(bank, a)]
    const b = l.booking_id && byId.get(l.booking_id)
    if (l.match_status === "matched" && b) {
      const party = b.direction === "income" ? "1300" : b.paid_by || claimOf(b, claimPattern) ? "1700" : "1600"
      const settled = b.direction === "expense" ? b.total_cents : -b.total_cents
      // The purchase it settles, so AFAS can clear that invoice's open item at the creditor (afas.js).
      lines.push(line(party, settled, party === "1600" ? { settling: b.id } : {}))
      const diff = -a - settled
      if (diff) {
        lines.push(line("4900", diff))
        if (Math.abs(diff) > Math.max(100, Math.round(Math.abs(settled) * 0.02)))
          flag(`diff:${l.id}`, `${l.date} ${l.counterparty} paid ${formatEUR(-a)} for a booking of ${formatEUR(b.total_cents)}: the difference ${formatEUR(diff)} is on 4900 Koersverschillen. A part payment or a wrong link?`)
      }
    } else if (l.match_status === "aggregate" && l.claim) lines.push(line("1700", -a))
    else if (l.match_status === "aggregate") lines.push(line(a < 0 ? "1600" : "1300", -a))
    else if (TAX_OFFICE.test(l.counterparty || "")) lines.push(line("1550", -a))
    else if (ibans.includes(l.counterparty_iban) && l.counterparty_iban !== l.account) {
      // A transfer between own accounts is posted once, from the side the money leaves.
      if (a > 0) continue
      lines.push(line(bankAccount(l.counterparty_iban), -a))
    }
    else if (l.match_status === "ignored") {
      const category = findRule(e.rules, `${l.counterparty} ${l.description}`, a < 0 ? "expense" : "income")?.category || ""
      const acc = categories[category.toLowerCase()]
      if (acc && chart[acc]) lines.push(line(acc, -a))
      else {
        lines.push(line("1900", -a))
        flag(`ignored:${l.id}`, `${l.date} ${l.counterparty} ${formatEUR(a)}: needs no document by rule, but has no category: on 1900 Vraagposten.`)
      }
    } else lines.push(line("1900", -a))
    entries.push({ id: l.id, date: l.date, journal: "bank", source: l.id, description: `${l.counterparty}${l.description ? `: ${l.description}` : ""}`, invoice: "", lines })
  }
  const open = e.bank.filter((l) => l.date <= to && !["matched", "aggregate", "ignored"].includes(l.match_status) && !TAX_OFFICE.test(l.counterparty || "") && !ibans.includes(l.counterparty_iban))
  if (open.length) flag("vraagposten", `${open.length} bank line(s) have no document: they wait on 1900 Vraagposten (${formatEUR(open.reduce((s, l) => s + l.amount_cents, 0))}) until their invoice or receipt is booked.`)

  // The opening balance is the accountant's: entered in entity.json, never derived (spec 3 Dec 2026).
  const opening = settings.opening
  if (opening && (!/^\d{4}-\d{2}-\d{2}$/.test(opening.date || "") || !(opening.lines?.length >= 2) || opening.lines.some((l) => !l.account || typeof l.amount !== "number" || !Number.isFinite(l.amount) || l.amount === 0)))
    throw new Error('entity.json "ledger.opening" needs a date (YYYY-MM-DD) and at least two lines, each an account and a non-zero amount in euros (debit positive, credit negative)')
  if (opening && opening.date <= to) {
    const lines = opening.lines.map((l) => line(String(l.account), Math.round(l.amount * 100)))
    entries.push({ id: "opening", date: opening.date, journal: "memoriaal", kind: "opening", source: "entity.json", description: opening.description || "Openingsbalans", invoice: "", lines })
  } else if (!opening) flag("opening", `No opening balance: share capital and the balances before the books start are not in the ledger. The accountant gives them; enter them in entity.json "ledger.opening".`)

  // Fixed assets: straight line over 36 months, from the month of purchase, one entry per month that has ended by `to`.
  for (const { b, cost } of assets) {
    const per = Math.round(cost / DEPRECIATION_MONTHS)
    let ym = b.date.slice(0, 7)
    for (let n = 1; n <= DEPRECIATION_MONTHS && monthEnd(ym) <= to; n++, ym = nextMonth(ym)) {
      const amount = n === DEPRECIATION_MONTHS ? cost - per * (DEPRECIATION_MONTHS - 1) : per
      // Short enough for an AFAS voucher number with a version and a reversal mark (second critic, 3 Dec 2026).
      entries.push({ id: `d${ym.replace("-", "")}-${b.id.replace(/^bk_/, "")}`, date: monthEnd(ym), journal: "memoriaal", kind: "depreciation", source: b.id, description: `Afschrijving ${b.counterparty} ${n}/${DEPRECIATION_MONTHS}`, invoice: "", lines: [line("4800", amount), line("0219", -amount)] })
    }
    flag(`asset:${b.id}`, `${b.counterparty} ${formatEUR(cost)} is a fixed asset, written off over ${DEPRECIATION_MONTHS} months. The term is the accountant's call.`)
  }

  // Each ended quarter: its BTW accounts move to 1550 Btw-afdracht at the form's whole-euro 5c, which the payment clears; the rounding goes to 4910.
  const start = e.config.start || entries.reduce((m, x) => (!m || x.date < m ? x.date : m), "") || to
  const settled = []
  for (let y = Number(start.slice(0, 4)); y <= Number(to.slice(0, 4)); y++)
    for (let q = 1; q <= 4; q++) {
      const r = quarterRange(`${y}-Q${q}`)
      if (r.to > to || r.to < start) continue
      const t = trialBalance(entries, r)
      const n = (acc) => (t[acc] ? t[acc].debit - t[acc].credit : 0)
      const net = n("1500") + n("1510") + n("1520")
      if (!n("1500") && !n("1510") && !n("1520")) continue
      const due = Math.round(toForm(computeReturn(e.bookings, r))["5c"] * 100)
      settled.push(due)
      entries.push({ id: `btw-${y}-Q${q}`, date: r.to, journal: "memoriaal", kind: "btw", source: `${y}-Q${q}`, description: `Btw ${y}-Q${q} naar af te dragen`, invoice: "", lines: [line("1500", -n("1500")), line("1510", -n("1510")), line("1520", -n("1520")), line("1550", -due), line("4910", net + due)] })
    }
  for (const x of entries)
    if (x.journal === "bank" && x.lines.some((l) => l.account === "1550")) {
      const paid = x.lines.find((l) => l.account === "1550").cents
      if (!settled.includes(paid)) flag(`tax:${x.id}`, `${x.date} ${x.description} ${formatEUR(-paid)} to the Belastingdienst fits no quarter's BTW: if it is another tax, give it its own account.`)
    }

  for (const x of entries) {
    const sum = x.lines.reduce((s, l) => s + l.cents, 0)
    if (sum !== 0) throw new Error(`journal entry ${x.id} does not balance: ${sum} cents`)
    x.lines = x.lines.filter((l) => l.cents !== 0)
    for (const l of x.lines) if (!chart[l.account]) throw new Error(`journal entry ${x.id}: account ${l.account} is not in the chart`)
  }
  entries.sort((a, b) => a.date.localeCompare(b.date) || a.id.localeCompare(b.id))
  return { entries, flags, chart }
}

/** Debit, credit and balance per account over the entries dated from..to (from may be ""). */
export function trialBalance(entries, { from = "", to }) {
  const t = {}
  for (const x of entries) {
    if (x.date < from || x.date > to) continue
    for (const l of x.lines) {
      const a = (t[l.account] ??= { debit: 0, credit: 0 })
      if (l.cents > 0) a.debit += l.cents
      else a.credit -= l.cents
    }
  }
  return t
}

/**
 * Balance sheet at `to` and profit and loss over from..to. The result of the year of `to` sits in
 * equity; earlier years' results as Overige reserves. Totals in cents.
 */
export function statements({ entries, chart }, { from, to }) {
  const all = trialBalance(entries, { to })
  const yearStart = `${to.slice(0, 4)}-01-01`
  const year = trialBalance(entries, { from: yearStart, to })
  const period = trialBalance(entries, { from, to })
  const net = (t, acc) => (t[acc] ? t[acc].debit - t[acc].credit : 0)
  const kind = (k) => Object.keys(chart).filter((a) => chart[a].kind === k).sort()
  const rows = (t, k, sign) => kind(k).map((a) => ({ account: a, name: chart[a].name, cents: sign * net(t, a) })).filter((r) => r.cents)
  const result = (t) => -[...kind("cost"), ...kind("revenue")].reduce((s, a) => s + net(t, a), 0)
  const assets = rows(all, "asset", 1)
  const liabilities = rows(all, "liability", -1)
  const thisYear = result(year)
  const reserves = result(all) - thisYear
  const sum = (r) => r.reduce((s, x) => s + x.cents, 0)
  const equity = [...rows(all, "equity", -1), ...(reserves ? [{ account: "", name: "Overige reserves", cents: reserves }] : []), { account: "", name: `Resultaat ${to.slice(0, 4)}`, cents: thisYear }]
  return {
    balance: { assets, liabilities, equity, totalAssets: sum(assets), totalLiabilities: sum(liabilities) + sum(equity) },
    pnl: { revenue: rows(period, "revenue", -1), costs: rows(period, "cost", 1), result: result(period) },
    trial: period,
  }
}

/**
 * Two checks. The bank: its own balances, followed line by line, must cover every line (else a line
 * is missing or doubled); this proves the feed is complete, not the balance itself. The BTW: each
 * ended quarter's BTW accounts against computeReturn on the same bookings; consistency, not a
 * second source. Two second sources: the bank's own account balance and the filed figures.
 */
export function crossChecks(e, { entries }, { to }) {
  const out = []
  const own = entries.filter((x) => x.kind !== "btw")
  const t = trialBalance(own, { to })
  const net = (a) => (t[a] ? t[a].debit - t[a].credit : 0)
  const ibans = (e.config.accounts || []).map((a) => (typeof a === "string" ? a : a.iban)).filter(Boolean)
  for (const [i, iban] of ibans.entries()) {
    const lines = e.bank.filter((l) => l.account === iban && l.date <= to)
    if (!lines.length) continue
    const label = `bank ${iban}: every line on the bank's own balance chain`
    if (!lines.every((l) => Number.isFinite(l.balance_after_cents))) {
      out.push({ check: label, ledger: net(String(1100 + i)), source: null, ok: null, note: "the bank lines carry no balance; compare with the closing balance on the statement" })
      continue
    }
    const chain = balanceChain(lines)
    const inOpening = entries.some((x) => x.kind === "opening" && x.lines.some((l) => l.account === String(1100 + i)))
    const ledger = net(String(1100 + i)) + (inOpening ? 0 : chain.opening ?? 0)
    out.push({
      check: label,
      ledger,
      source: chain.complete ? chain.closing : null,
      ok: chain.complete && ledger === chain.closing,
      note: !chain.complete ? `the bank's balances do not chain line to line (${lines.length - chain.used} line(s) off the chain): a bank line is missing or doubled` : chain.opening && !inOpening ? `opening balance ${formatEUR(chain.opening)} is not in the ledger yet` : "",
    })
  }
  for (const [i, iban] of ibans.entries()) {
    const qonto = (e.config.accounts || []).some((a) => a.iban === iban && a.bank === "qonto")
    const b = e.config.balances?.[iban]
    if (qonto && !b) out.push({ check: `bank ${iban}: the bank's own account balance`, ledger: null, source: null, ok: null, note: "Qonto gave no balance yet; the daily fetch asks for it" })
    else if (b && daysBetween(b.at.slice(0, 10), to) > 3) out.push({ check: `bank ${iban}: the bank's own account balance is old`, ledger: null, source: null, ok: null, note: `the last balance is of ${b.at.slice(0, 10)}: the daily Qonto fetch failed since then; check the run log` })
  }
  for (const [iban, b] of Object.entries(e.config.balances || {})) {
    const i = ibans.indexOf(iban)
    const day = b.at.slice(0, 10)
    if (i < 0 || day > to) continue
    const lines = e.bank.filter((l) => l.account === iban && l.date <= day)
    const inOpening = entries.some((x) => x.kind === "opening" && x.lines.some((l) => l.account === String(1100 + i)))
    const opening = !inOpening && lines.every((l) => Number.isFinite(l.balance_after_cents)) ? (balanceChain(lines).opening ?? 0) : 0
    const at = trialBalance(own, { to: day })
    const ledger = (at[String(1100 + i)] ? at[String(1100 + i)].debit - at[String(1100 + i)].credit : 0) + opening
    out.push({ check: `bank ${iban}: the bank's own account balance`, ledger, source: b.cents, ok: ledger === b.cents, note: `fetched ${b.at.slice(0, 16).replace("T", " ")}${ledger === b.cents ? "" : "; a line settled after that moment, or a missing line, explains a difference"}` })
  }
  for (const [q, f] of Object.entries(e.config.filed_figures || {})) {
    const r = quarterRange(q)
    if (r.to > to) continue
    const form = toForm(computeReturn(e.bookings, r))
    const changed = filedChanges(e, q, r)
    for (const box of ["5a", "5b", "5c"]) {
      if (!Number.isFinite(f[box])) continue
      const ok = form[box] === f[box]
      out.push({ check: `BTW ${q} ${box} against the filed return`, ledger: form[box] * 100, source: f[box] * 100, ok, note: `whole euros, filed ${e.config.filed?.[q] || "?"}${ok ? "" : `; the books changed since: ${changed}`}` })
    }
  }
  const start = e.config.start || own[0]?.date || to
  for (let y = Number(start.slice(0, 4)); y <= Number(to.slice(0, 4)); y++)
    for (let q = 1; q <= 4; q++) {
      const r = quarterRange(`${y}-Q${q}`)
      if (r.to > to || r.to < start) continue
      const ret = computeReturn(e.bookings, r)
      const qt = trialBalance(own, r)
      const n = (a) => (qt[a] ? qt[a].debit - qt[a].credit : 0)
      const note = "same bookings as the return: consistency, not the filed figures"
      out.push({ check: `BTW ${y}-Q${q} 5a`, ledger: -(n("1500") + n("1510")), source: ret["5a"], ok: -(n("1500") + n("1510")) === ret["5a"], note })
      out.push({ check: `BTW ${y}-Q${q} 5b`, ledger: n("1520"), source: ret["5b"], ok: n("1520") === ret["5b"], note })
    }
  return out
}

/** The quarter's bookings as filed: what `fm filed` stores, to name what changed since (spec 3 Dec 2026). */
export function filedSnapshot(bookings, r) {
  return bookings.filter((b) => b.date >= r.from && b.date <= r.to).map((b) => ({ id: b.id, date: b.date, counterparty: b.counterparty, direction: b.direction, btw_type: b.btw_type || "", vat_rate: b.vat_rate ?? null, total_cents: b.total_cents, vat_cents: b.vat_cents ?? 0, status: b.status || "" })).sort((a, b) => a.id.localeCompare(b.id))
}

function filedChanges(e, q, r) {
  const file = path.join(e.p?.dir || "", "returns", `${q}-filed-bookings.json`)
  if (!e.p || !fs.existsSync(file)) return `no snapshot of the filed bookings (returns/${q}-filed-bookings.json), so the bookings behind it are not named`
  const snap = JSON.parse(fs.readFileSync(file, "utf8"))
  const then = new Map(snap.bookings.map((b) => [b.id, b]))
  const late = snap.taken && snap.filed && snap.taken > snap.filed ? `(the snapshot was taken ${snap.taken}, after filing on ${snap.filed}: what changed in between is not named) ` : ""
  const now = new Map(filedSnapshot(e.bookings, r).map((b) => [b.id, b]))
  const name = (b) => `${b.date} ${b.counterparty} ${formatEUR(b.total_cents)}`
  const keys = ["direction", "btw_type", "vat_rate", "total_cents", "vat_cents", "status"]
  const added = [...now.values()].filter((b) => !then.has(b.id)).map((b) => `added ${name(b)} (${b.btw_type || "no BTW type"})`)
  const gone = [...then.values()].filter((b) => !now.has(b.id)).map((b) => `removed ${name(b)}`)
  const diff = [...now.values()].filter((b) => then.has(b.id) && keys.some((k) => then.get(b.id)[k] !== b[k])).map((b) => `changed ${name(b)} (${keys.filter((k) => then.get(b.id)[k] !== b[k]).map((k) => `${k} ${then.get(b.id)[k]} → ${b[k]}`).join(", ")})`)
  const all = [...added, ...gone, ...diff]
  return late + (all.length ? all.join("; ") : "no booking changed since the snapshot")
}

/** Walks the bank's balances from the one line no other line leads to; backs up when a repeated balance leads the wrong way. */
export function balanceChain(lines) {
  const after = new Set(lines.map((l) => l.balance_after_cents))
  const starts = lines.filter((l) => !after.has(l.balance_after_cents - l.amount_cents))
  const tries = starts.length ? starts : lines.filter((l) => l.balance_after_cents - l.amount_cents === 0)
  const next = new Map()
  for (const l of lines) next.set(l.balance_after_cents - l.amount_cents, [...(next.get(l.balance_after_cents - l.amount_cents) || []), l])
  let best = { used: 0, closing: null, opening: null }
  for (const first of tries.slice(0, 3)) {
    const used = new Set()
    let steps = 0
    const walk = (l) => {
      if (++steps > 200000) return false
      used.add(l.id)
      if (used.size > best.used) best = { used: used.size, closing: l.balance_after_cents, opening: first.balance_after_cents - first.amount_cents }
      if (used.size === lines.length) return true
      for (const n of next.get(l.balance_after_cents) || []) if (!used.has(n.id) && walk(n)) return true
      used.delete(l.id)
      return false
    }
    if (walk(first)) return { complete: true, used: lines.length, closing: best.closing, opening: best.opening }
  }
  return { complete: false, used: best.used, closing: best.closing, opening: best.opening }
}

/** The ledger as one Markdown page: checks, what is not right yet, balance sheet, profit and loss, trial balance. */
export function renderLedger(e, j, { from, to }) {
  const s = statements(j, { from, to })
  const checks = crossChecks(e, j, { to })
  const eur = (c) => formatEUR(c)
  const L = [`# Grootboek ${e.config.name}, ${from} t/m ${to}`, "", "Gemaakt uit de boekhouding. Concept: de rekeningen en de afschrijvingstermijn zijn die van de accountant.", ""]
  L.push("## Controles", "", "| Controle | Grootboek | Bron | |", "|---|---|---|---|")
  for (const c of checks) L.push(`| ${c.check} | ${c.ledger === null ? "?" : eur(c.ledger)} | ${c.source === null ? "?" : eur(c.source)} | ${c.ok === null ? "niet te controleren" : c.ok ? "klopt" : "**verschil**"}${c.note ? `; ${c.note}` : ""} |`)
  L.push("")
  if (j.flags.length) L.push("## Nog niet goed", "", ...j.flags.map((f) => `- ${f.text}`), "")
  const block = (title, rows, total) => [`### ${title}`, "", "| Rekening | | Bedrag |", "|---|---|---|", ...rows.map((r) => `| ${r.account} | ${r.name} | ${eur(r.cents)} |`), `| | **Totaal** | **${eur(total)}** |`, ""]
  L.push(`## Balans per ${to}`, "")
  L.push(...block("Activa", s.balance.assets, s.balance.totalAssets))
  L.push(...block("Passiva", [...s.balance.liabilities, ...s.balance.equity], s.balance.totalLiabilities))
  L.push(`## Winst- en verliesrekening ${from} t/m ${to}`, "")
  L.push(...block("Opbrengsten", s.pnl.revenue, s.pnl.revenue.reduce((x, r) => x + r.cents, 0)))
  L.push(...block("Kosten", s.pnl.costs, s.pnl.costs.reduce((x, r) => x + r.cents, 0)))
  L.push(`**Resultaat: ${eur(s.pnl.result)}**`, "")
  L.push("## Proefbalans", "", "| Rekening | | Debet | Credit |", "|---|---|---|---|")
  for (const a of Object.keys(s.trial).sort()) L.push(`| ${a} | ${j.chart[a].name} | ${eur(s.trial[a].debit)} | ${eur(s.trial[a].credit)} |`)
  return L.join("\n") + "\n"
}
