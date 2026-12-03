// Fetch bank transactions into a company's inbox. Today: Qonto, for every account in
// entity.json with "bank": "qonto" and an IBAN. The next `fm run` imports the file.
import fs from "node:fs"
import path from "node:path"
import { loadEntity } from "../entity.js"
import { fetchQontoRaw, fetchQontoBalance } from "../import/qonto.js"

const day = (ms) => new Date(ms).toISOString().slice(0, 10)

/** Fetch Qonto for one company. `credentials` is { user, secret } or null. */
export async function fetchQonto(dir, { credentials, daysBack = 40, today, fetchImpl, clock }) {
  const e = loadEntity(dir)
  const accounts = (e.config.accounts || []).filter((a) => a.bank === "qonto")
  if (!accounts.length) return { entity: e.config.name, skipped: "no Qonto account" }
  if (!credentials?.secret) return { entity: e.config.name, skipped: "no Qonto API key stored" }
  if (!accounts.some((a) => a.iban)) return { entity: e.config.name, skipped: "no Qonto IBAN in entity.json" }
  const now = Date.parse(today)
  let fetched = 0
  const files = []
  for (const acc of accounts.filter((a) => a.iban)) {
    // Fetch from a week before the newest line already in the ledger, so a long gap is filled.
    // Without any line yet, fetch from the company's start date. Overlap is harmless: ids dedupe.
    const last = e.bank.filter((l) => l.source === "qonto" && l.account === acc.iban).reduce((m, l) => (l.date > m ? l.date : m), "")
    let from = last ? day(Date.parse(last) - 7 * 86400000) : e.config.start || day(now - 400 * 86400000)
    if (from > day(now - daysBack * 86400000)) from = day(now - daysBack * 86400000)
    const raw = await fetchQontoRaw({ login: credentials.user, secretKey: credentials.secret, iban: acc.iban, from, to: today, fetchImpl })
    const balance = await fetchQontoBalance({ login: credentials.user, secretKey: credentials.secret, iban: acc.iban, fetchImpl, ...(clock ? { now: clock } : {}) }).catch(() => null)
    fs.mkdirSync(e.p.inbox, { recursive: true })
    let out = path.join(e.p.inbox, `qonto-${acc.iban}-${today}.json`)
    // A file not yet imported is never replaced: the next import reads both, and ids dedupe.
    for (let i = 2; fs.existsSync(out); i++) out = path.join(e.p.inbox, `qonto-${acc.iban}-${today}-${i}.json`)
    // Today is not complete yet, so the data covers up to yesterday.
    fs.writeFileSync(out, JSON.stringify({ iban: acc.iban, covered_until: day(now - 86400000), ...(balance ? { balance } : {}), transactions: raw }, null, 1))
    fetched += raw.length
    files.push(out)
  }
  return { entity: e.config.name, fetched, files }
}
