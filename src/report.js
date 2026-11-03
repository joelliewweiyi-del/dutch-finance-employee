// The quarterly return as a document a person can check line by line and then type in.
import { RUBRIEKEN } from "./btw.js"
import { formatEUR } from "./money.js"
import { toForm, formatWhole as whole } from "./form.js"

const STATUS_NL = {
  matched: "gekoppeld aan een factuur",
  aggregate: "valt onder een verzamelboeking",
  ignored: "geen document nodig",
  attached: "bon in de bank, nog niet geboekt",
  missing: "document ontbreekt",
}

function row(cells) {
  return `| ${cells.join(" | ")} |`
}

export function renderReport({ entity, quarter, due, ret, bankLines, bookings, today, coveredUntil }) {
  const byId = new Map(bookings.map((b) => [b.id, b]))
  const L = []
  const open = ret.issues.length
  L.push(`# BTW-aangifte ${quarter} — ${entity.name}`)
  L.push("")
  L.push(`Periode ${ret.from} t/m ${ret.to}. Aangifte en betaling uiterlijk ${due}.`)
  L.push(entity.btw_id ? `Btw-nummer ${entity.btw_id}.` : "")
  L.push("")
  const bankUntil = coveredUntil ?? bankLines.reduce((m, l) => (l.date > m ? l.date : m), "")
  L.push(
    open
      ? `**CONCEPT.** Nog ${open} open punt${open === 1 ? "" : "en"}. Vul deze aangifte pas in als die lijst leeg is.`
      : !today || today <= ret.to
        ? `**CONCEPT.** Het kwartaal loopt nog tot ${ret.to}.`
        : bankUntil < ret.to
          ? `**CONCEPT.** De bankgegevens lopen tot ${bankUntil || "(nog geen)"}, het kwartaal tot ${ret.to}. Lever eerst het afschrift aan.`
          : "**Klaar om in te vullen.** Geen open punten.",
  )
  L.push("")
  const f = toForm(ret)
  L.push("## Zo vult u het formulier in")
  L.push("")
  L.push("Hele euro's, afgerond in uw voordeel: verschuldigde btw naar beneden, voorbelasting naar boven.")
  L.push("")
  L.push(row(["Rubriek", "Omzet", "Btw"]))
  L.push(row(["---", "---:", "---:"]))
  for (const r of f.rows) L.push(row([r.rubriek, whole(r.omzet), r.btw === null ? "" : whole(r.btw)]))
  L.push(row(["5a", "", whole(f["5a"])]))
  L.push(row(["5b", "", whole(f["5b"])]))
  L.push(row(["5c", "", `**${whole(f["5c"])}**`]))
  L.push("")
  L.push("## Tot op de cent")
  L.push("")
  L.push(row(["Rubriek", "Omschrijving", "Omzet", "Btw", "Regels"]))
  L.push(row(["---", "---", "---:", "---:", "---:"]))
  for (const [k, label] of Object.entries(RUBRIEKEN)) {
    const r = ret.rubrieken[k]
    if (!r.ids.length) continue
    L.push(row([k, label, formatEUR(r.omzet), formatEUR(r.btw), r.ids.length]))
  }
  L.push(row(["5a", "Verschuldigde omzetbelasting", "", formatEUR(ret["5a"]), ""]))
  L.push(row(["5b", "Voorbelasting", "", formatEUR(ret["5b"]), ret["5b_ids"].length]))
  L.push(
    row([
      "5c",
      ret["5c"] >= 0 ? "**Te betalen**" : "**Terug te vragen**",
      "",
      `**${formatEUR(Math.abs(ret["5c"]))}**`,
      "",
    ]),
  )
  L.push("")
  L.push(`Alle bedragen in euro, tot op de cent. ${ret.bookings} boekingen in deze periode.`)
  L.push("")

  if (open) {
    L.push("## Open punten")
    L.push("")
    for (const i of ret.issues) L.push(`- ${i.text}`)
    L.push("")
  }

  L.push("## Per rubriek")
  L.push("")
  const sections = Object.keys(RUBRIEKEN).filter((k) => ret.rubrieken[k].ids.length)
  for (const k of sections) {
    L.push(`### ${k} — ${RUBRIEKEN[k]}`)
    L.push("")
    L.push(row(["Datum", "Wederpartij", "Factuur", "Excl. btw", "Btw", "Document"]))
    L.push(row(["---", "---", "---", "---:", "---:", "---"]))
    for (const line of ret.rubrieken[k].lines) {
      const b = byId.get(line.id)
      L.push(row([b.date, b.counterparty, b.invoice_number || b.description, formatEUR(line.omzet), formatEUR(line.btw), (b.documents || []).join("<br>") || "—"]))
    }
    L.push("")
  }
  const plain5b = ret["5b_ids"].filter((id) => !sections.some((k) => ret.rubrieken[k].ids.includes(id)))
  if (plain5b.length) {
    L.push("### 5b — Voorbelasting op Nederlandse facturen")
    L.push("")
    L.push(row(["Datum", "Wederpartij", "Factuur", "Excl. btw", "Btw", "Document"]))
    L.push(row(["---", "---", "---", "---:", "---:", "---"]))
    for (const id of plain5b) {
      const b = byId.get(id)
      L.push(row([b.date, b.counterparty, b.invoice_number || b.description, formatEUR(b.base_cents), formatEUR(b.vat_cents), (b.documents || []).join("<br>") || "—"]))
    }
    L.push("")
  }

  const lines = bankLines.filter((l) => l.date >= ret.from && l.date <= ret.to)
  if (lines.length) {
    L.push("## Bank: heeft elke betaling een document?")
    L.push("")
    const counts = {}
    for (const l of lines) counts[l.match_status] = (counts[l.match_status] || 0) + 1
    L.push(row(["Status", "Regels"]))
    L.push(row(["---", "---:"]))
    for (const [s, n] of Object.entries(counts)) L.push(row([STATUS_NL[s] || s, n]))
    L.push("")
    const missing = lines.filter((l) => l.match_status === "missing")
    if (missing.length) {
      L.push(`Zonder document (${missing.length}):`)
      L.push("")
      L.push(row(["Datum", "Wederpartij", "Bedrag"]))
      L.push(row(["---", "---", "---:"]))
      for (const l of missing) L.push(row([l.date, l.counterparty, formatEUR(l.amount_cents)]))
      L.push("")
    }
  }
  return L.filter((x, i, a) => !(x === "" && a[i - 1] === "")).join("\n") + "\n"
}
