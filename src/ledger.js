// The double-entry ledger from the books, for a package such as AFAS (./afas.js); docs/ledger.md. Every entry balances; its BTW agrees with computeReturn.
import { computeReturn, quarterRange, selfAssessed } from "./btw.js"
import { claimOf } from "./modules/claims.js"
import { findRule } from "./rules.js"
import { formatEUR } from "./money.js"

/** The default chart, numbered the usual Dutch way. An entity can add or rename accounts in entity.json "ledger.accounts". */
export const CHART = {
  "0210": { name: "Inventaris en computers", kind: "asset" },
  "0219": { name: "Afschrijving inventaris", kind: "asset" },
  "1100": { name: "Bank", kind: "asset" },
  "1300": { name: "Debiteuren", kind: "asset" },
  "1520": { name: "Voorbelasting", kind: "asset" },
  "1500": { name: "Btw af te dragen", kind: "liability" },
  "1510": { name: "Btw verlegd af te dragen", kind: "liability" },
  "1550": { name: "Btw betaald aan de Belastingdienst", kind: "liability" },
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
  "4999": { name: "Overige kosten", kind: "cost" },
  "7000": { name: "Inkopen", kind: "cost" },
  "8000": { name: "Omzet", kind: "revenue" },
}

/** rules.csv categories to accounts. An entity adds its own in entity.json "ledger.categories". */
export const CATEGORIES = {
  software: "4000", compute: "4010", hosting: "4010", huisvesting: "4100", reis: "4200", marketing: "4300",
  advies: "4400", notaris: "4400", bankkosten: "4500", belastingen: "4600", koersverschil: "4900",
  omzet: "8000", inventaris: "0210", representatie: "4310", administratie: "4410", uitbesteed_werk: "4700",
  inkopen: "7000", overig: "4999", overige: "4999", telecom: "4020",
}

const REVERSE = new Set(["verlegd", "icl_verwerving", "import"])
const DEPRECIATION_MONTHS = 36
const TAX_OFFICE = /belastingdienst/i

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
      if (!b.btw_type) flag(`type:${b.id}`, `${b.date} ${b.counterparty} ${formatEUR(total)}: no BTW type; its BTW is treated as deductible, as the return does.`)
      if (REVERSE.has(b.btw_type)) {
        const t = selfAssessed(b)
        lines.push(line(acc, total - vat, { btw }), line("1520", t, { btw }), line("1510", -t, { btw }))
        if (vat) lines.push(line("1520", vat, { btw }))
      } else if (!b.btw_type || b.btw_type === "binnenland") lines.push(line(acc, total - vat, { btw }), ...(vat ? [line("1520", vat, { btw })] : []))
      else lines.push(line(acc, total, { btw }))
      const claim = b.paid_by || claimOf(b, claimPattern)
      lines.push(line(claim ? "1700" : "1600", -total))
      if (acc === "0210") assets.push({ b, cost: total - (REVERSE.has(b.btw_type) || !b.btw_type || b.btw_type === "binnenland" ? vat : 0) })
    } else {
      const out = !b.btw_type || b.btw_type === "binnenland" ? vat : 0
      lines.push(line("1300", total), line(acc, -(total - out), { btw }), ...(out ? [line("1500", -out, { btw })] : []))
    }
    entries.push({ id: b.id, date: b.date, journal: b.direction === "expense" ? "inkoop" : "verkoop", source: b.id, description: `${b.counterparty}${b.description ? `: ${b.description}` : ""}`, invoice: b.invoice_number || "", lines })
  }

  for (const l of e.bank) {
    if (!l.date || l.date > to) continue
    const bank = bankAccount(l.account)
    const a = l.amount_cents
    const lines = [line(bank, a)]
    const b = l.booking_id && byId.get(l.booking_id)
    if (l.match_status === "matched" && b) {
      const party = b.direction === "expense" ? "1600" : "1300"
      const settled = b.direction === "expense" ? b.total_cents : -b.total_cents
      lines.push(line(party, settled))
      if (-a !== settled) lines.push(line("4900", -a - settled))
    } else if (l.match_status === "aggregate" && l.claim) lines.push(line("1700", -a))
    else if (l.match_status === "aggregate") lines.push(line(a < 0 ? "1600" : "1300", -a))
    else if (TAX_OFFICE.test(l.counterparty || "")) lines.push(line("1550", -a))
    else if (ibans.includes(l.counterparty_iban) && l.counterparty_iban !== l.account) lines.push(line(bankAccount(l.counterparty_iban), -a))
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

  // Fixed assets: straight line over 36 months, from the month of purchase, one entry per month that has ended by `to`.
  for (const { b, cost } of assets) {
    const per = Math.round(cost / DEPRECIATION_MONTHS)
    let ym = b.date.slice(0, 7)
    for (let n = 1; n <= DEPRECIATION_MONTHS && monthEnd(ym) <= to; n++, ym = nextMonth(ym)) {
      const amount = n === DEPRECIATION_MONTHS ? cost - per * (DEPRECIATION_MONTHS - 1) : per
      entries.push({ id: `dep-${b.id}-${ym}`, date: monthEnd(ym), journal: "memoriaal", source: b.id, description: `Afschrijving ${b.counterparty} ${n}/${DEPRECIATION_MONTHS}`, invoice: "", lines: [line("4800", amount), line("0219", -amount)] })
    }
    flag(`asset:${b.id}`, `${b.counterparty} ${formatEUR(cost)} is a fixed asset, written off over ${DEPRECIATION_MONTHS} months. The term is the accountant's call.`)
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
 * equity; earlier years' results as Overige reserves. Totals in cents; `balanced` checks assets = liabilities + equity.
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
    balanced: sum(assets) === sum(liabilities) + sum(equity),
    pnl: { revenue: rows(period, "revenue", -1), costs: rows(period, "cost", 1), result: result(period) },
    trial: period,
  }
}

/**
 * The checks against a second source (Rule: a total is checked by a count that does not see it):
 * each bank account's ledger balance against the bank's own balance after its last line, and each
 * ended quarter's BTW accounts against computeReturn.
 */
export function crossChecks(e, { entries }, { to }) {
  const out = []
  const t = trialBalance(entries, { to })
  const net = (a) => (t[a] ? t[a].debit - t[a].credit : 0)
  const ibans = (e.config.accounts || []).map((a) => (typeof a === "string" ? a : a.iban)).filter(Boolean)
  for (const [i, iban] of ibans.entries()) {
    // Follow the bank's own balances line by line: same-day lines have no order, and a gap means a missing line.
    const lines = e.bank.filter((l) => l.account === iban && l.date <= to)
    if (!lines.length) continue
    if (!lines.every((l) => Number.isFinite(l.balance_after_cents))) {
      out.push({ check: `bank ${iban}`, ledger: net(String(1100 + i)), source: null, ok: null, note: "the bank lines carry no balance; compare with the closing balance on the statement" })
      continue
    }
    const after = new Set(lines.map((l) => l.balance_after_cents))
    const next = new Map()
    for (const l of lines) next.set(l.balance_after_cents - l.amount_cents, [...(next.get(l.balance_after_cents - l.amount_cents) || []), l])
    const starts = lines.filter((l) => !after.has(l.balance_after_cents - l.amount_cents))
    const opening = starts.length === 1 ? starts[0].balance_after_cents - starts[0].amount_cents : null
    let bal = opening
    const used = new Set()
    for (;;) {
      const l = (next.get(bal) || []).find((x) => !used.has(x.id))
      if (!l) break
      used.add(l.id)
      bal = l.balance_after_cents
    }
    const chained = opening !== null && used.size === lines.length
    const ledger = net(String(1100 + i)) + (opening || 0)
    out.push({
      check: `bank ${iban}`,
      ledger,
      source: chained ? bal : null,
      ok: chained && ledger === bal,
      note: !chained ? `the bank's balances do not chain line to line (${lines.length - used.size} line(s) off the chain): a bank line is missing or doubled` : opening ? `opening balance ${formatEUR(opening)} is not in the ledger yet` : "",
    })
  }
  const start = e.config.start || entries[0]?.date || to
  for (let y = Number(start.slice(0, 4)); y <= Number(to.slice(0, 4)); y++)
    for (let q = 1; q <= 4; q++) {
      const r = quarterRange(`${y}-Q${q}`)
      if (r.to > to || r.to < start) continue
      const ret = computeReturn(e.bookings, r)
      const qt = trialBalance(entries, r)
      const n = (a) => (qt[a] ? qt[a].debit - qt[a].credit : 0)
      out.push({ check: `BTW ${y}-Q${q} 5a`, ledger: -(n("1500") + n("1510")), source: ret["5a"], ok: -(n("1500") + n("1510")) === ret["5a"] })
      out.push({ check: `BTW ${y}-Q${q} 5b`, ledger: n("1520"), source: ret["5b"], ok: n("1520") === ret["5b"] })
    }
  return out
}

/** The ledger as one Markdown page: checks, what is not right yet, balance sheet, profit and loss, trial balance. */
export function renderLedger(e, j, { from, to }) {
  const s = statements(j, { from, to })
  const checks = crossChecks(e, j, { to })
  const eur = (c) => formatEUR(c)
  const L = [`# Grootboek ${e.config.name}, ${from} t/m ${to}`, "", "Gemaakt uit de boekhouding. Concept: de rekeningen en de afschrijvingstermijn zijn die van de accountant.", ""]
  L.push("## Controles", "", "| Controle | Grootboek | Bron | |", "|---|---|---|---|")
  for (const c of checks) L.push(`| ${c.check} | ${eur(c.ledger)} | ${c.source === null ? "?" : eur(c.source)} | ${c.ok === null ? "niet te controleren" : c.ok ? "klopt" : "**verschil**"}${c.note ? `; ${c.note}` : ""} |`)
  L.push("", `Balans in evenwicht: ${s.balanced ? "ja" : "**nee**"}.`, "")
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
