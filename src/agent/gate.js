// The gate: a second, independent judge on what the reader read. It never approves anything; it
// marks a read row "checked twice" or names what it disagrees with, so a person looks there first.
//
// A gate is { check(text, read, company) -> Promise<{ fields, agree, notes }> }:
//   text     the document text (a scan without text is not checked)
//   read     the reader's answer: { date, total, vat, btw_type, ... }
//   company  entity.json of the company the document belongs to
//   fields   { date, total, vat, btw_type }: true (agrees), false (disagrees) or null (not checked)
//
// The built-in gate is Jev (TypeSafe), a classifier that only judges: it is asked yes/no
// statements and picks between options, never writes text. Through OpenRouter's decisions API.
// A plugin can bring another gate with `gate: { check }`.
import { parseAmount } from "../money.js"

export const JEV_URL = "https://openrouter.ai/api/alpha/decisions"

// Thresholds for the BTW statements, tuned on 79 real receipts and checked on 79 others that the
// tuning never saw (Jev and Claude Sonnet agreed on 71; those 71 were all right).
export const THRESHOLDS = { dutch_btw_charged: 0.2, reverse_charge: 0.6, foreign_vat: 0.4, exempt_kind: 0.5, verify: 0.5 }

/** The BTW statements Jev answers about one document. Each is one literal judgment. */
export const BTW_QUESTIONS = {
  supplier_location: {
    type: "choice",
    instructions: {
      question: "Where is the seller of `document.text` established?",
      focus: "The seller is the party that issues the document and is paid. Use its address, its VAT number and its company form. Norway, Switzerland and the United Kingdom are outside the EU.",
    },
    criteria: {
      netherlands: { what: "The seller is in the Netherlands.", examples: ["B.V. in Amsterdam", "VAT number NL…B01"] },
      eu_other: { what: "The seller is in another EU country.", examples: ["Google Ireland", "a GmbH in Germany", "a company in Denmark or Poland"] },
      outside_eu: { what: "The seller is outside the EU.", examples: ["a US company", "a UK Limited", "a company in Norway (AS)", "a Swiss AG"] },
      unclear: { what: "The text does not show where the seller is." },
    },
  },
  dutch_btw_charged: {
    type: "noul",
    instructions: "The seller charges Dutch BTW on this purchase: `document.text` shows a BTW (btw, VAT) amount or a BTW rate of 21% or 9% added to the price.",
    criteria: { true: ["btw 21% € 21,00", "incl. 9% btw"], false: ["btw 0%", "BTW verlegd", "VAT reverse charge", "no BTW line at all", "foreign VAT such as French TVA"] },
  },
  reverse_charge: {
    type: "noul",
    instructions: "`document.text` says that the VAT or BTW is reverse-charged to the customer (btw verlegd, VAT reverse charge, Article 196, autoliquidation).",
    criteria: { true: ["BTW verlegd", "VAT reverse charge - Article 196"], false: ["btw 21%", "no mention of VAT"] },
  },
  foreign_vat: {
    type: "noul",
    instructions: "The seller charges a foreign VAT (for example French TVA, German MwSt, Danish moms) on this purchase.",
    criteria: { true: ["TVA 20% on a French hotel bill", "MwSt 19% from a German shop"], false: ["Dutch BTW", "no VAT charged", "reverse charge"] },
  },
  exempt_kind: {
    type: "noul",
    instructions: "This purchase is insurance, a bank or payment charge, interest, residential rent, medical care or education.",
    criteria: { true: ["insurance premium", "bank fee"], false: ["software subscription", "food"] },
  },
}

/** Code turns the statements into a BTW type; the same mapping the books use. */
export function composeBtwType(a, t = THRESHOLDS) {
  const yes = (k) => a[k].noul >= t[k]
  const where = a.supplier_location.choice
  if (yes("reverse_charge") && where === "netherlands") return "verlegd"
  if (yes("dutch_btw_charged")) return "binnenland"
  if (yes("foreign_vat")) return "buitenlandse_btw"
  if (where === "eu_other") return "icl_verwerving"
  if (where === "outside_eu") return "import"
  if (yes("exempt_kind")) return "vrijgesteld"
  return "binnenland"
}

const eur = (c) => (c / 100).toFixed(2).replace(".", ",")
const nlDate = (d) => `${d.slice(8, 10)}-${d.slice(5, 7)}-${d.slice(0, 4)}`
const cents = (v) => {
  try {
    return v === undefined || v === null || v === "" ? null : parseAmount(String(v))
  } catch {
    return null
  }
}

/** The yes/no checks of the values the reader read. Only values the reader gave are checked. */
export function verifyQuestions(read) {
  const q = (instructions) => ({ type: "noul", instructions })
  const out = {}
  // A check of the swapped date (6 May or 5 June) was tried on 40 real receipts on 7 Oct 2026: it
  // flagged two right dates and caught none, so it is not asked.
  if (/^\d{4}-\d{2}-\d{2}$/.test(read.date || "")) out.date = q(`The invoice or receipt date of \`document.text\` is ${nlDate(read.date)} (day-month-year).`)
  const total = cents(read.total)
  if (total !== null) out.total = q(`The total amount including BTW on \`document.text\` is € ${eur(Math.abs(total))}.`)
  const vat = cents(read.vat)
  if (vat !== null && vat !== 0) out.vat = q(`The BTW (VAT) amount on \`document.text\` is € ${eur(Math.abs(vat))}.`)
  return out
}

/** The company as Jev sees it: who "company" is, so it can tell buyer from seller. */
export function companyState(config) {
  return {
    name: config.name,
    ...(config.kvk ? { kvk: config.kvk } : {}),
    ...(config.btw_id ? { btw_id: config.btw_id } : {}),
    ibans: (config.accounts || []).map((a) => (typeof a === "string" ? a : a.iban)).filter(Boolean),
    ...(config.context ? { business: config.context } : {}),
  }
}

/** Turn Jev's answers into the gate's verdict. Exported for tests. */
export function verdict(answers, read, t = THRESHOLDS) {
  const fields = { date: null, total: null, vat: null, btw_type: null }
  const notes = []
  for (const k of ["date", "total", "vat"]) {
    if (!answers[k]) continue
    fields[k] = answers[k].noul >= t.verify
    if (!fields[k]) notes.push(`Jev doubts the ${k === "vat" ? "BTW amount" : k} (p ${answers[k].noul.toFixed(2)})`)
  }
  if (answers.supplier_location && read.btw_type) {
    const jev = composeBtwType(answers, t)
    fields.btw_type = jev === read.btw_type
    if (!fields.btw_type) notes.push(`Jev reads BTW type ${jev}`)
  }
  const checked = Object.values(fields).filter((v) => v !== null)
  return { fields, agree: checked.length > 0 && checked.every(Boolean), notes }
}

/** The Jev gate. `apiKey` is an OpenRouter key; `fetchImpl` is for tests. */
export function jevGate({ apiKey, model = "typesafe/jev-1.13", fetchImpl = fetch, retries = 3 } = {}) {
  if (!apiKey) throw new Error("the Jev gate needs an OpenRouter API key (see docs/agent.md, Secrets)")
  return {
    async check(text, read, company) {
      const questions = { ...verifyQuestions(read), ...(read.btw_type ? BTW_QUESTIONS : {}) }
      const body = JSON.stringify({ model, state: { company: companyState(company), document: { text: text.slice(0, 12000) } }, questions })
      let last = ""
      for (let attempt = 0; attempt <= retries; attempt++) {
        const r = await fetchImpl(JEV_URL, { method: "POST", headers: { Authorization: `Bearer ${apiKey}`, "Content-Type": "application/json" }, body })
        if (r.ok) {
          const d = await r.json()
          return { ...verdict(d.answers || {}, read), cost: d.usage?.cost ?? null }
        }
        last = `HTTP ${r.status}`
        // Busy or rate-limited: wait and try again. Anything else is final.
        if (![429, 500, 502, 503, 529].includes(r.status)) break
        await new Promise((s) => setTimeout(s, 1500 * 2 ** attempt))
      }
      throw new Error(`Jev: ${last}`)
    },
  }
}

/** The gate from the settings, or null. A plugin's gate wins. */
export function makeGate(settings, plugins, readSecret) {
  const fromPlugin = plugins.find((p) => p.gate)
  if (fromPlugin) return fromPlugin.gate
  if (!settings || settings.provider === "none") return null
  if (settings.provider === "jev") return jevGate({ apiKey: readSecret(settings.secret)?.secret, model: settings.model })
  throw new Error(`unknown gate provider "${settings.provider}": use "jev", "none", or a plugin with a gate`)
}
