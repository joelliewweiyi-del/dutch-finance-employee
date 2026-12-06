// What AFAS holds against the ledger itself, per account through a month: AFAS's own count is the second source, not the log (Rule 18.2; critic, 3 Dec 2026).
import { entryLines, postable } from "./afas.js"
import { looksOurs } from "./afas-post.js"
import { isReference } from "./afas-docs.js"

const cents = (n) => Math.round((Number(n) || 0) * 100)
const idOf = (voucher) => String(voucher ?? "").replace(/^R/, "").replace(/~\d+$/, "")

/** rows: Profit_Transactions_Allocated of the administration; a line whose voucher is no ledger entry is someone else's. */
export function compareWithAfas(j, afas, rows, { to, log = { entries: {}, history: [] } }) {
  const end = `${to}-31`
  const expected = new Map()
  const ids = new Set([...Object.keys(log.entries || {}), ...(log.history || []).map((h) => h.id)])
  // AFAS reports a creditor line on the creditor's collective account, so the ledger is counted on general-ledger accounts.
  const { creditor, ...gl } = afas
  for (const x of postable(j.entries, afas)) {
    if (x.date > end) continue
    ids.add(x.id)
    for (const l of entryLines(x, gl, new Set())) expected.set(l.AcNr, (expected.get(l.AcNr) || 0) + cents(l.AmDe) - cents(l.AmCr))
  }
  const actual = new Map()
  const outside = new Map()
  let matched = 0
  for (const r of rows) {
    if (`${r.Year}-${String(r.Period).padStart(2, "0")}` > to) continue
    const net = cents(r.AmtDebit) - cents(r.AmtCredit)
    if (ids.has(idOf(r.VoucherNo)) || looksOurs(r.VoucherNo)) {
      matched++
      actual.set(String(r.AccountNo), (actual.get(String(r.AccountNo)) || 0) + net)
    } else {
      const o = `journal ${r.JournalId} account ${r.AccountNo}`
      outside.set(o, (outside.get(o) || 0) + net)
    }
  }
  const differences = []
  for (const k of new Set([...expected.keys(), ...actual.keys()])) {
    const want = expected.get(k) || 0
    const got = actual.get(k) || 0
    if (want !== got) differences.push({ account: k, ledger: want, afas: got })
  }
  differences.sort((a, b) => a.account.localeCompare(b.account))
  const note = expected.size && !matched ? "no AFAS line carries a voucher number of a ledger entry: nothing is posted yet, or the read connector's VoucherNo is not the BpNr sent; check one entry in AFAS by hand" : ""
  return { differences, attachments: afas.attachments ? coverage(j, log, end) : null, outside: [...outside].filter(([, n]) => n).map(([k, n]) => ({ key: k, cents: n })).sort((a, b) => a.key.localeCompare(b.key)), matched, note }
}

/** Per posted creditor invoice: which of its own documents in the folder AFAS has as a dossier item, by the log. */
function coverage(j, log, end) {
  const byId = new Map(j.entries.map((x) => [x.id, x]))
  const out = { attached: 0, missing: [], withoutDocuments: [] }
  for (const [id, p] of Object.entries(log.entries || {})) {
    const x = byId.get(id)
    if (!p.invoice_id || !x || x.date > end) continue
    const docs = (x.documents || []).filter((d) => !isReference(d))
    if (!docs.length) out.withoutDocuments.push(p.voucher)
    for (const d of docs) {
      if (p.attachments?.[d]?.invoice_id === p.invoice_id) out.attached++
      else out.missing.push({ id, voucher: p.voucher, document: d })
    }
  }
  return out
}
