// The return as you type it into the form: whole euros, rounded in your favour.
//
// Source: Belastingdienst, "Btw-bedrag afronden": "In de btw-aangifte rondt u de btw-bedragen af op
// hele euro's. Dit mag u in uw voordeel doen."
// In your favour means: BTW you owe (1a-4b) rounds down, BTW you deduct (5b) rounds up. Turnover
// has no tax effect and rounds down. 5a and 5c follow from the rounded figures, as the form does.
import { RUBRIEKEN } from "./btw.js"

const down = (c) => Math.floor(c / 100)
const up = (c) => Math.ceil(c / 100)

/** Whole euros the Dutch way: 12345 -> "12.345". */
export const formatWhole = (n) => (n < 0 ? "-" : "") + String(Math.abs(n)).replace(/\B(?=(\d{3})+(?!\d))/g, ".")

export function toForm(ret) {
  const rows = []
  let v5a = 0
  for (const k of Object.keys(RUBRIEKEN)) {
    const r = ret.rubrieken[k]
    if (!r.ids.length) continue
    const hasBtw = !["1e", "3b"].includes(k)
    const btw = hasBtw ? down(r.btw) : null
    if (hasBtw) v5a += btw
    rows.push({ rubriek: k, omzet: down(r.omzet), btw })
  }
  const v5b = up(ret["5b"])
  return { rows, "5a": v5a, "5b": v5b, "5c": v5a - v5b }
}
