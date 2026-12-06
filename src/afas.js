// The ledger as AFAS FiEntries payloads. Fields: AFAS OpenAPI "Mutaties" 9.9.12; mapping: docs/ledger.md.
import crypto from "node:crypto"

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

/** The pilot creditor and the PDF upload are optional; a wrong setting stops before anything is planned. */
export function requireSubledger(afas = {}) {
  if (afas.creditor !== undefined && (typeof afas.creditor !== "string" || !afas.creditor || afas.creditor.length > LIMITS.AcNr))
    throw new Error(`entity.json "ledger.afas.creditor" must be the AFAS creditor number as text of at most ${LIMITS.AcNr} characters, e.g. "50000". Ask the AFAS administrator for the pilot creditor's number, or remove the setting to post payables to the general ledger.`)
  const a = afas.attachments
  if (a === undefined) return
  if (!afas.creditor) throw new Error('entity.json "ledger.afas.attachments" needs "ledger.afas.creditor": AFAS links a PDF to a purchase invoice, and a purchase invoice exists only at a creditor. Add the creditor number, or remove "attachments".')
  // The dossier item type differs per administration, so it is never guessed.
  if (!Number.isInteger(a?.subject_type)) throw new Error('entity.json "ledger.afas.attachments.subject_type" must be the number of the AFAS dossier item type (StId) for purchase invoices, e.g. 7. Ask the AFAS administrator which type to use.')
  if (a.bc_id !== undefined && (typeof a.bc_id !== "string" || !a.bc_id || a.bc_id.length > 15)) throw new Error('entity.json "ledger.afas.attachments.bc_id" must be the creditor\'s organisation number in AFAS (BcId) as text of at most 15 characters, or left out.')
  if (a.max_bytes !== undefined && !(Number.isInteger(a.max_bytes) && a.max_bytes > 0)) throw new Error('entity.json "ledger.afas.attachments.max_bytes" must be a whole number of bytes above 0, or left out for 10 MB.')
}

/** A purchase that owes the supplier (1600, not a private claim on 1700) goes to the creditor when one is set. */
export const inSubledger = (x, afas = {}) => Boolean(afas.creditor) && x.journal === "inkoop" && x.lines.some((l) => l.account === "1600")

/** Our own purchase invoice number (InId) at the creditor: the same on every run, and a new one per version, as AFAS keeps every invoice it booked. */
export function invoiceIdOf(id, version = 1) {
  const n = `B${crypto.createHash("sha256").update(String(id)).digest("hex").slice(0, 8)}${version > 1 ? `v${version}` : ""}`
  if (n.length > LIMITS.InId) throw new Error(`entry ${id} reached version ${version}: its AFAS invoice number ${n} is longer than ${LIMITS.InId} characters. Find out why this entry keeps changing before it is posted again.`)
  return n
}

/**
 * One entry's lines as FiEntries fields (without EnNo). Missing codes go to `problems`. With a creditor,
 * `invoiceId` puts a purchase's payable on that invoice at the creditor, and `invoiceOf(bookingId)` gives
 * the invoice a payment settles, so AFAS clears the open item (docs/ledger.md).
 */
export function entryLines(x, afas, problems, { invoiceId = null, invoiceOf = () => null } = {}) {
  const accounts = afas.accounts || {}
  const vat = afas.vat || {}
  const invoiceFits = !invoiceId && x.invoice && x.invoice.length <= LIMITS.InId
  // InId holds our own number at the creditor, so the supplier's goes in the text.
  const inText = x.invoice && (invoiceId ? !x.description.includes(x.invoice) : !invoiceFits)
  const ds = `${x.description}${inText ? ` (factuur ${x.invoice})` : ""}`.slice(0, LIMITS.Ds)
  return x.lines.map((l) => {
    const open = afas.creditor && l.account === "1600" ? invoiceId || (l.settling && invoiceOf(l.settling)) || null : null
    const inId = invoiceId || open || (invoiceFits ? x.invoice : null)
    const Fields = {
      VaAs: open ? "3" : "1",
      AcNr: open ? String(afas.creditor) : String(accounts[l.account] || l.account),
      EnDa: x.date,
      BpDa: x.date,
      BpNr: x.id.slice(0, LIMITS.BpNr),
      ...(inId ? { InId: inId } : {}),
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

/** A FiEntryPar body for one journal and month; `entries` is a list of line lists, one per entry. AuNu false keeps AFAS from numbering a creditor invoice itself. */
export function payloadBody({ journal, date, entries }, afas) {
  const journals = { ...JOURNALS, ...(afas.journals || {}) }
  const lines = entries.flatMap((ls, i) => ls.map((Fields) => ({ Fields: { EnNo: i + 1, ...Fields } })))
  const de = lines.reduce((s, l) => s + Math.round(l.Fields.AmDe * 100), 0)
  const cr = lines.reduce((s, l) => s + Math.round(l.Fields.AmCr * 100), 0)
  if (de !== cr) throw new Error(`AFAS payload ${journal} ${date} does not balance: debit ${de}, credit ${cr} cents`)
  return { FiEntryPar: { Element: { Fields: { Year: Number(date.slice(0, 4)), Peri: Number(date.slice(5, 7)), UnId: afas.unit, JoCo: String(journals[journal]), ...(afas.creditor ? { AuNu: false } : {}) }, Objects: { FiEntries: { Element: lines } } } } }
}
