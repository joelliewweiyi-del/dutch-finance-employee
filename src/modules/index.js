// Modules: the finance functions beyond the BTW return. Each module reads one company's books
// and returns what a person should know. A module never changes the books.
//
// A module is an object:
//
//   name                   short id, also the report file name: reports/<name>.md
//   title                  heading of the report
//   run(e, today, ctx)     returns { messages, markdown, data }
//
//     e        the company: { config, bank, bookings, rules, p } (see ../entity.js)
//     today    YYYY-MM-DD
//     ctx      { coveredUntil, settings }: the day the bank data reaches, and this module's
//              settings from entity.json ("modules": { "<name>": { ... } })
//     messages [{ level: "act" | "info", key, text }]. "act" is money or a deadline; "info" is
//              housekeeping. `key` is stable, so a person can dismiss it: fm dismiss <dir> <key>
//     markdown the report, or "" for none
//     data     numbers for the dashboard and for other tools
//
// A plugin adds its own modules with `modules: [ ... ]` (see ../agent/plugins.js).
import subscriptions from "./subscriptions.js"
import payables from "./payables.js"
import receivables from "./receivables.js"
import pnl from "./pnl.js"
import cash from "./cash.js"
import claims from "./claims.js"
import duplicates from "./duplicates.js"

export const BUILTIN = [duplicates, subscriptions, payables, receivables, claims, pnl, cash]

/**
 * Run the modules for one company. entity.json may switch modules off with
 * "modules": { "<name>": false }. A module that throws becomes an error line; the others run.
 */
export function runModules(e, today, { coveredUntil = "", extra = [] } = {}) {
  const conf = e.config.modules || {}
  const dismissed = new Set(e.config.dismissed || [])
  const out = []
  for (const m of [...BUILTIN, ...extra]) {
    if (conf[m.name] === false) continue
    try {
      const r = m.run(e, today, { coveredUntil, settings: conf[m.name] || {} })
      const messages = (r.messages || []).filter((x) => !dismissed.has(x.key))
      out.push({ name: m.name, title: m.title, messages, markdown: r.markdown || "", data: r.data || {} })
    } catch (err) {
      out.push({ name: m.name, title: m.title, error: err.message, messages: [], markdown: "", data: {} })
    }
  }
  return out
}
