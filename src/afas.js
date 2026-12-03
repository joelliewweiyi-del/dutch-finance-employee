// The ledger as AFAS FiEntries payloads. Fields: AFAS OpenAPI "Mutaties" 9.9.12; mapping: docs/ledger.md.
export const LIMITS = { BpNr: 32, InId: 12, Ds: 255, AcNr: 16, VaId: 3 }
const JOURNALS = { inkoop: "10", verkoop: "20", bank: "50", memoriaal: "90" }
const amount = (cents) => Math.round(cents) / 100

/** The entries that go to AFAS: AFAS writes off assets and settles BTW itself, and the accountant books the opening balance, so those go along only when asked. */
export function postable(entries, afas = {}) {
  const asked = { depreciation: afas.depreciation, btw: afas.btw_settlement, opening: afas.opening }
  return entries.filter((x) => !x.kind || asked[x.kind] === true)
}

export function requireUnit(afas = {}) {
  if (!Number.isInteger(afas.unit)) throw new Error('entity.json "ledger.afas.unit" must be the AFAS administration number (UnId), e.g. 3. Ask the AFAS administrator which number this company has.')
}

/** One entry's lines as FiEntries fields (without EnNo). Missing codes go to `problems`. */
export function entryLines(x, afas, problems) {
  const accounts = afas.accounts || {}
  const vat = afas.vat || {}
  const invoiceFits = x.invoice && x.invoice.length <= LIMITS.InId
  const ds = `${x.description}${x.invoice && !invoiceFits ? ` (factuur ${x.invoice})` : ""}`.slice(0, LIMITS.Ds)
  return x.lines.map((l) => {
    const Fields = {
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
    return Fields
  })
}

/** A FiEntryPar body for one journal and month; `entries` is a list of line lists, one per entry. */
export function payloadBody({ journal, date, entries }, afas) {
  const journals = { ...JOURNALS, ...(afas.journals || {}) }
  const lines = entries.flatMap((ls, i) => ls.map((Fields) => ({ Fields: { EnNo: i + 1, ...Fields } })))
  const de = lines.reduce((s, l) => s + Math.round(l.Fields.AmDe * 100), 0)
  const cr = lines.reduce((s, l) => s + Math.round(l.Fields.AmCr * 100), 0)
  if (de !== cr) throw new Error(`AFAS payload ${journal} ${date} does not balance: debit ${de}, credit ${cr} cents`)
  return { FiEntryPar: { Element: { Fields: { Year: Number(date.slice(0, 4)), Peri: Number(date.slice(5, 7)), UnId: afas.unit, JoCo: String(journals[journal]) }, Objects: { FiEntries: { Element: lines } } } } }
}

/** Files to read: one payload per journal per month. Returns { payloads: [{ name, body }], problems: [text] }. */
export function toFiEntries({ entries }, afas = {}) {
  requireUnit(afas)
  const problems = new Set()
  const groups = new Map()
  for (const x of postable(entries, afas)) {
    const key = `${x.journal}-${x.date.slice(0, 7)}`
    if (!groups.has(key)) groups.set(key, { journal: x.journal, date: x.date, entries: [] })
    groups.get(key).entries.push(entryLines(x, afas, problems))
  }
  const payloads = [...groups].map(([key, g]) => ({ name: `${key}.json`, body: payloadBody(g, afas) }))
  return { payloads: payloads.sort((a, b) => a.name.localeCompare(b.name)), problems: [...problems].sort() }
}
