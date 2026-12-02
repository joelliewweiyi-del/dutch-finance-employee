// The ledger as AFAS FiEntries payloads, one per journal per month, written as files and never sent. Fields: AFAS OpenAPI "Mutaties" 9.9.12; mapping: docs/ledger.md.
const LIMITS = { BpNr: 32, InId: 12, Ds: 255, AcNr: 16, VaId: 3 }
const JOURNALS = { inkoop: "10", verkoop: "20", bank: "50", memoriaal: "90" }
const amount = (cents) => Math.round(cents) / 100

/** Returns { payloads: [{ name, body }], problems: [text] }. Throws when no administration number is set. */
export function toFiEntries({ entries }, afas = {}) {
  // AFAS's own fixed-asset module may write off the assets; the agent's depreciation goes along only when asked.
  // AFAS settles BTW from its own VAT codes, so the agent's quarter settlement goes along only when asked.
  entries = entries.filter((x) => (x.kind !== "depreciation" || afas.depreciation === true) && (x.kind !== "btw" || afas.btw_settlement === true))
  if (!Number.isInteger(afas.unit)) throw new Error('entity.json "ledger.afas.unit" must be the AFAS administration number (UnId), e.g. 3. Ask the AFAS administrator which number Bara has.')
  const journals = { ...JOURNALS, ...(afas.journals || {}) }
  const accounts = afas.accounts || {}
  const vat = afas.vat || {}
  const problems = new Set()
  const groups = new Map()
  for (const x of entries) {
    const key = `${x.journal}-${x.date.slice(0, 7)}`
    if (!groups.has(key)) groups.set(key, [])
    // EnNo, required by the schema, keeps each entry's lines together in the payload.
    const EnNo = new Set(groups.get(key).map((l) => l.Fields.EnNo)).size + 1
    const invoiceFits = x.invoice && x.invoice.length <= LIMITS.InId
    const ds = `${x.description}${x.invoice && !invoiceFits ? ` (factuur ${x.invoice})` : ""}`.slice(0, LIMITS.Ds)
    for (const l of x.lines) {
      const Fields = {
        EnNo,
        VaAs: "1",
        AcNr: String(accounts[l.account] || l.account),
        EnDa: x.date,
        BpDa: x.date,
        BpNr: x.id.slice(0, LIMITS.BpNr),
        ...(invoiceFits ? { InId: x.invoice } : {}),
        Ds: ds,
        AmDe: amount(l.cents > 0 ? l.cents : 0),
        AmCr: amount(l.cents < 0 ? -l.cents : 0),
      }
      if (l.btw) {
        if (vat[l.btw] && String(vat[l.btw]).length > LIMITS.VaId) throw new Error(`AFAS VAT code "${vat[l.btw]}" for ${l.btw} is longer than ${LIMITS.VaId} characters`)
        if (vat[l.btw]) Fields.VaId = String(vat[l.btw])
        else problems.add(`no AFAS VAT code for "${l.btw}": add it to ledger.afas.vat`)
      }
      if (Fields.AcNr.length > LIMITS.AcNr) problems.add(`account ${Fields.AcNr} is longer than ${LIMITS.AcNr} characters`)
      groups.get(key).push({ Fields })
    }
  }
  const payloads = []
  for (const [key, lines] of groups) {
    const [journal, ym] = [key.split("-")[0], key.slice(key.indexOf("-") + 1)]
    const de = lines.reduce((s, l) => s + Math.round(l.Fields.AmDe * 100), 0)
    const cr = lines.reduce((s, l) => s + Math.round(l.Fields.AmCr * 100), 0)
    if (de !== cr) throw new Error(`AFAS payload ${key} does not balance: debit ${de}, credit ${cr} cents`)
    payloads.push({
      name: `${key}.json`,
      body: { FiEntryPar: { Element: { Fields: { Year: Number(ym.slice(0, 4)), Peri: Number(ym.slice(5, 7)), UnId: afas.unit, JoCo: String(journals[journal]) }, Objects: { FiEntries: { Element: lines } } } } },
    })
  }
  return { payloads: payloads.sort((a, b) => a.name.localeCompare(b.name)), problems: [...problems].sort() }
}
