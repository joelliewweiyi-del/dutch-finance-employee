// A proposal to map the ledger's accounts to the AFAS chart export; a person copies it into entity.json, so a wrong match is caught before posting (spec 3 Dec 2026).
const KEYWORDS = {
  "0210": ["inventaris", "computers", "hardware"],
  "0219": ["afschrijvinginventaris", "cumafschrinventaris"],
  "1100": ["bank", "qonto"],
  "1300": ["debiteuren"],
  "1500": ["btwafdragen", "tebetalenbtw", "btwverkoop", "afdragenbtw"],
  "1510": ["btwverlegd", "verlegdebtw"],
  "1520": ["voorbelasting", "tevorderenbtw", "btwtevorderen", "btwinkoop"],
  "1550": ["btwafdracht", "afdrachtbtw", "btwrekeningcourant", "btwaangifte"],
  "1600": ["crediteuren"],
  "1700": ["declaraties", "tebetalenkosten"],
  "1900": ["vraagposten", "tussenrekening"],
  "4000": ["software", "abonnement", "licentie"],
  "4010": ["hosting", "rekenkracht", "cloud", "automatisering"],
  "4020": ["telefoon", "internet"],
  "4100": ["huisvesting", "huur"],
  "4200": ["reiskosten", "reisenverblijf", "verblijfkosten"],
  "4300": ["marketing", "reclame", "advertentie"],
  "4310": ["representatie"],
  "4400": ["advies", "notaris", "juridisch"],
  "4410": ["administratie", "accountant"],
  "4500": ["bankkosten"],
  "4600": ["belastingen"],
  "4700": ["uitbesteedwerk", "uitbesteding"],
  "4800": ["afschrijving"],
  "4900": ["koersverschil"],
  "4910": ["afrondingsverschil", "betalingsverschil"],
  "4999": ["overigekosten", "algemenekosten"],
  "7000": ["inkopen", "kostprijs"],
  "8000": ["omzet"],
}
const norm = (s) => String(s).toLowerCase().normalize("NFD").replace(/[^a-z0-9]/g, "")

/** Rows of a chart export: CSV with number and name, separated by ; , or tab; a header row is skipped. */
export function parseChart(text) {
  const rows = []
  for (const raw of text.split(/\r?\n/)) {
    if (!raw.trim()) continue
    const sep = raw.includes(";") ? ";" : raw.includes("\t") ? "\t" : ","
    const [number, ...rest] = raw.split(sep).map((c) => c.trim().replace(/^"|"$/g, ""))
    if (!/^\d+$/.test(number)) continue
    rows.push({ number, name: rest.join(" ").trim() })
  }
  if (!rows.length) throw new Error("the chart export holds no rows that start with an account number. Export the chart from AFAS as CSV (number; name), then run again.")
  return rows
}

/** For each account the ledger uses: the AFAS account by equal name, else by one keyword hit; several or none stay open. */
export function proposeMapping(used, chart, rows) {
  return used.map((account) => {
    const name = chart[account]?.name || ""
    const same = rows.find((r) => r.number === account)
    const byName = rows.filter((r) => norm(r.name) === norm(name))
    const hits = rows.filter((r) => (KEYWORDS[account] || []).some((k) => norm(r.name).includes(k)))
    const base = { account, name, sameNumber: same ? same.name : null }
    if (byName.length === 1) return { ...base, afas: byName[0].number, afasName: byName[0].name, how: "same name" }
    if (hits.length === 1) return { ...base, afas: hits[0].number, afasName: hits[0].name, how: "keyword" }
    return { ...base, afas: null, afasName: null, how: hits.length ? `open: ${hits.length} candidates (${hits.slice(0, 5).map((h) => `${h.number} ${h.name}`).join("; ")})` : "open: no candidate" }
  })
}
