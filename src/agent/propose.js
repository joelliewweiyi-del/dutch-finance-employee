// For counterparties no rule knows, ask the model to propose a rule. Writes proposed rules only:
// a person approves them (fm approve), and only approved rules count.
import { loadEntity } from "../entity.js"
import { classify, writeRules } from "../rules.js"
import { BTW_TYPES } from "../btw.js"
import { extractJson, TYPES_HELP } from "./model.js"

export function buildPrompt(config, unknown) {
  return `You help the bookkeeper of ${config.name}${config.context ? ` (${config.context})` : ""}, a Dutch company.
For each counterparty below, propose how its bookings enter the Dutch BTW return.

BTW types:
${TYPES_HELP}

Counterparties (direction, name, up to three example bookings with amounts in cents):
${unknown.map((u, i) => `${i + 1}. ${u.direction} | ${u.counterparty} | ${u.examples.join(" ; ")}`).join("\n")}

Answer with only a JSON array, one object per counterparty, in the same order:
[{"match": "<short text that appears in the name>", "direction": "income|expense", "btw_type": "<one type>", "vat_rate": <number or null>, "reason": "<one sentence>"}]
When you cannot tell, use your best guess and say so in the reason. Every answer is checked by a person.`
}

export function validate(answer, unknown, today = new Date().toISOString().slice(0, 10)) {
  if (!Array.isArray(answer)) throw new Error("answer is not a list")
  const out = []
  answer.forEach((a, i) => {
    const u = unknown[i]
    if (!u) return
    if (!BTW_TYPES.includes(a.btw_type)) return
    const match = String(a.match || "").trim()
    // A match that starts with "/" is read as a regular expression; a model proposes plain text only.
    if (!match || match.startsWith("/") || /[\r\n]/.test(match) || !u.counterparty.toLowerCase().includes(match.toLowerCase())) return
    // Only a plain number is a rate: any other text could smuggle a line into rules.csv.
    const none = a.vat_rate === null || a.vat_rate === undefined || a.vat_rate === ""
    if (!none && !(typeof a.vat_rate === "number" && Number.isFinite(a.vat_rate) && a.vat_rate >= 0 && a.vat_rate <= 100)) return
    out.push({
      match,
      direction: u.direction,
      btw_type: a.btw_type,
      vat_rate: none ? "" : a.vat_rate,
      bank: "match",
      category: "",
      status: "proposed",
      note: `model ${today}: ${String(a.reason || "").replace(/\s+/g, " ").slice(0, 200)}`,
    })
  })
  return out
}

/** Propose rules for one company's unknown counterparties. */
export function proposeRules(dir, { model, tiers, today }) {
  const e = loadEntity(dir)
  const { unknown } = classify(e.bookings, e.rules)
  if (unknown.length === 0) return { entity: e.config.name, proposed: 0 }
  const answer = extractJson(model.ask(buildPrompt(e.config, unknown), { model: tiers.rules }))
  const rules = validate(answer, unknown, today)
  writeRules(e.p.rules, [...e.rules, ...rules])
  return { entity: e.config.name, unknown: unknown.length, proposed: rules.length, rejected: unknown.length - rules.length }
}
