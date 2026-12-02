// The quarterly return as a document a person can check line by line and then type in.
// Dutch by default; "en" gives the same report in English. The box numbers are the form's own.
import { RUBRIEKEN } from "./btw.js"
import { formatEUR } from "./money.js"
import { toForm, formatWhole as whole } from "./form.js"

const NL = {
  title: (q, name) => `# BTW-aangifte ${q} — ${name}`,
  period: (from, to, due) => `Periode ${from} t/m ${to}. Aangifte en betaling uiterlijk ${due}.`,
  btwId: (id) => `Btw-nummer ${id}.`,
  open: (n) => `**CONCEPT.** Nog ${n} open punt${n === 1 ? "" : "en"}. Vul deze aangifte pas in als die lijst leeg is.`,
  running: (to) => `**CONCEPT.** Het kwartaal loopt nog tot ${to}.`,
  bankShort: (until, to) => `**CONCEPT.** De bankgegevens lopen tot ${until || "(nog geen)"}, het kwartaal tot ${to}. Lever eerst het afschrift aan.`,
  ready: "**Klaar om in te vullen.** Geen open punten.",
  filed: (date, n) =>
    `**Ingediend${/^\d{4}-\d{2}-\d{2}$/.test(date) ? ` op ${date}.**` : `.** (${date})`} Niet opnieuw indienen.${n ? ` Sinds de aangifte ${n === 1 ? "is er 1 open punt" : `zijn er ${n} open punten`}: wat het kwartaal nog verandert, is een correctie. Tot €1.000 btw mag die in de volgende aangifte, daarboven met een suppletie.` : ""}`,
  form: "## Zo vult u het formulier in",
  rounding: "Hele euro's, afgerond in uw voordeel: verschuldigde btw naar beneden, voorbelasting naar boven.",
  formHead: ["Rubriek", "Omzet", "Btw"],
  cents: "## Tot op de cent",
  centsHead: ["Rubriek", "Omschrijving", "Omzet", "Btw", "Regels"],
  boxes: RUBRIEKEN,
  v5a: "Verschuldigde omzetbelasting",
  v5b: "Voorbelasting",
  pay: "**Te betalen**",
  refund: "**Terug te vragen**",
  footer: (n) => `Alle bedragen in euro, tot op de cent. ${n} boekingen in deze periode.`,
  openPoints: "## Open punten",
  perBox: "## Per rubriek",
  lineHead: ["Datum", "Wederpartij", "Factuur", "Excl. btw", "Btw", "Document"],
  plain5b: "### 5b — Voorbelasting op Nederlandse facturen",
  bank: "## Bank: heeft elke betaling een document?",
  bankHead: ["Status", "Regels"],
  status: {
    matched: "gekoppeld aan een factuur",
    aggregate: "valt onder een verzamelboeking",
    ignored: "geen document nodig",
    attached: "bon in de bank, nog niet geboekt",
    missing: "document ontbreekt",
  },
  noDoc: (n) => `Zonder document (${n}):`,
  noDocHead: (n, eur) => `**${n} betaling${n === 1 ? "" : "en"} zonder document** (${eur}). De btw daarop trekt u niet af. Zoek de bonnen, of geef een regel met bank "ignore" waar geen document hoort.`,
  missingHead: ["Datum", "Wederpartij", "Bedrag"],
}

const EN = {
  title: (q, name) => `# BTW return ${q} — ${name}`,
  period: (from, to, due) => `Period ${from} to ${to}. File and pay by ${due}.`,
  btwId: (id) => `BTW number ${id}.`,
  open: (n) => `**DRAFT.** ${n} open point${n === 1 ? "" : "s"} left. Do not file until that list is empty.`,
  running: (to) => `**DRAFT.** The quarter runs until ${to}.`,
  bankShort: (until, to) => `**DRAFT.** The bank data runs until ${until || "(none yet)"}, the quarter until ${to}. Add the statement first.`,
  ready: "**Ready to file.** No open points.",
  filed: (date, n) =>
    `**Filed${/^\d{4}-\d{2}-\d{2}$/.test(date) ? ` on ${date}.**` : `.** (${date})`} Do not file it again.${n ? ` Since the return, ${n} open point${n === 1 ? " has" : "s have"} come up: what still changes this quarter is a correction. Up to €1,000 of BTW it may go in the next return, above that in a supplementary return (suppletie).` : ""}`,
  form: "## What to type into the form",
  rounding: "Whole euros, rounded in your favour: BTW you owe rounds down, BTW you deduct rounds up.",
  formHead: ["Box", "Turnover", "BTW"],
  cents: "## To the cent",
  centsHead: ["Box", "Description", "Turnover", "BTW", "Lines"],
  boxes: {
    "1a": "Supplies and services at the standard rate (21%)",
    "1b": "Supplies and services at the reduced rate (9%)",
    "1c": "Supplies and services at other rates, except 0%",
    "1e": "Supplies and services at 0%, or not taxed with you",
    "2a": "Supplies and services reverse-charged to you",
    "3b": "Supplies to, or services in, other EU countries",
    "4a": "Supplies and services from outside the EU",
    "4b": "Supplies and services from other EU countries",
  },
  v5a: "BTW owed",
  v5b: "BTW you deduct (voorbelasting)",
  pay: "**To pay**",
  refund: "**To reclaim**",
  footer: (n) => `All amounts in euros, to the cent. ${n} bookings in this period.`,
  openPoints: "## Open points",
  perBox: "## Per box",
  lineHead: ["Date", "Counterparty", "Invoice", "Excl. BTW", "BTW", "Document"],
  plain5b: "### 5b — BTW on Dutch invoices",
  bank: "## Bank: does every payment have a document?",
  bankHead: ["Status", "Lines"],
  status: {
    matched: "matched to an invoice",
    aggregate: "covered by a periodic booking",
    ignored: "needs no document",
    attached: "receipt in the bank line, not booked yet",
    missing: "document missing",
  },
  noDoc: (n) => `Without a document (${n}):`,
  noDocHead: (n, eur) => `**${n} payment${n === 1 ? "" : "s"} without a document** (${eur}). No BTW is deducted on them. Find the receipts, or give a rule with bank "ignore" where no document belongs.`,
  missingHead: ["Date", "Counterparty", "Amount"],
}

function row(cells) {
  return `| ${cells.join(" | ")} |`
}

export function renderReport({ entity, quarter, due, ret, bankLines, bookings, today, coveredUntil, lang = entity.lang }) {
  if (lang && !["nl", "en"].includes(lang)) throw new Error(`report language must be "nl" or "en", got ${lang}`)
  const T = lang === "en" ? EN : NL
  const byId = new Map(bookings.map((b) => [b.id, b]))
  const L = []
  const open = ret.issues.length
  L.push(T.title(quarter, entity.name))
  L.push("")
  L.push(T.period(ret.from, ret.to, due))
  L.push(entity.btw_id ? T.btwId(entity.btw_id) : "")
  L.push("")
  const bankUntil = coveredUntil ?? bankLines.reduce((m, l) => (l.date > m ? l.date : m), "")
  // A filed quarter is history: a new document in it is a correction, never a reason to file again.
  const filedOn = entity.filed?.[quarter]
  L.push(filedOn ? T.filed(filedOn, open) : open ? T.open(open) : !today || today <= ret.to ? T.running(ret.to) : bankUntil < ret.to ? T.bankShort(bankUntil, ret.to) : T.ready)
  L.push("")
  if (ret.no_document.count) {
    L.push(T.noDocHead(ret.no_document.count, formatEUR(ret.no_document.cents)))
    L.push("")
  }
  const f = toForm(ret)
  L.push(T.form)
  L.push("")
  L.push(T.rounding)
  L.push("")
  L.push(row(T.formHead))
  L.push(row(["---", "---:", "---:"]))
  for (const r of f.rows) L.push(row([r.rubriek, whole(r.omzet), r.btw === null ? "" : whole(r.btw)]))
  L.push(row(["5a", "", whole(f["5a"])]))
  L.push(row(["5b", "", whole(f["5b"])]))
  L.push(row(["5c", "", `**${whole(f["5c"])}**`]))
  L.push("")
  L.push(T.cents)
  L.push("")
  L.push(row(T.centsHead))
  L.push(row(["---", "---", "---:", "---:", "---:"]))
  for (const k of Object.keys(RUBRIEKEN)) {
    const r = ret.rubrieken[k]
    if (!r.ids.length) continue
    L.push(row([k, T.boxes[k], formatEUR(r.omzet), formatEUR(r.btw), r.ids.length]))
  }
  L.push(row(["5a", T.v5a, "", formatEUR(ret["5a"]), ""]))
  L.push(row(["5b", T.v5b, "", formatEUR(ret["5b"]), ret["5b_ids"].length]))
  L.push(row(["5c", ret["5c"] >= 0 ? T.pay : T.refund, "", `**${formatEUR(Math.abs(ret["5c"]))}**`, ""]))
  L.push("")
  L.push(T.footer(ret.bookings))
  L.push("")

  if (open) {
    L.push(T.openPoints)
    L.push("")
    for (const i of ret.issues) L.push(`- ${i.text}`)
    L.push("")
  }

  L.push(T.perBox)
  L.push("")
  const sections = Object.keys(RUBRIEKEN).filter((k) => ret.rubrieken[k].ids.length)
  for (const k of sections) {
    L.push(`### ${k} — ${T.boxes[k]}`)
    L.push("")
    L.push(row(T.lineHead))
    L.push(row(["---", "---", "---", "---:", "---:", "---"]))
    for (const line of ret.rubrieken[k].lines) {
      const b = byId.get(line.id)
      L.push(row([b.date, b.counterparty, b.invoice_number || b.description, formatEUR(line.omzet), formatEUR(line.btw), (b.documents || []).join("<br>") || "—"]))
    }
    L.push("")
  }
  const plain5b = ret["5b_ids"].filter((id) => !sections.some((k) => ret.rubrieken[k].ids.includes(id)))
  if (plain5b.length) {
    L.push(T.plain5b)
    L.push("")
    L.push(row(T.lineHead))
    L.push(row(["---", "---", "---", "---:", "---:", "---"]))
    for (const id of plain5b) {
      const b = byId.get(id)
      L.push(row([b.date, b.counterparty, b.invoice_number || b.description, formatEUR(b.base_cents), formatEUR(b.vat_cents), (b.documents || []).join("<br>") || "—"]))
    }
    L.push("")
  }

  const lines = bankLines.filter((l) => l.date >= ret.from && l.date <= ret.to)
  if (lines.length) {
    L.push(T.bank)
    L.push("")
    const counts = {}
    for (const l of lines) counts[l.match_status] = (counts[l.match_status] || 0) + 1
    L.push(row(T.bankHead))
    L.push(row(["---", "---:"]))
    for (const [s, n] of Object.entries(counts)) L.push(row([T.status[s] || s, n]))
    L.push("")
    const missing = lines.filter((l) => l.match_status === "missing")
    if (missing.length) {
      L.push(T.noDoc(missing.length))
      L.push("")
      L.push(row(T.missingHead))
      L.push(row(["---", "---", "---:"]))
      for (const l of missing) L.push(row([l.date, l.counterparty, formatEUR(l.amount_cents)]))
      L.push("")
    }
  }
  return L.filter((x, i, a) => !(x === "" && a[i - 1] === "")).join("\n") + "\n"
}
