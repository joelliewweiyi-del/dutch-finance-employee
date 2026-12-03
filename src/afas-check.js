// What AFAS holds against the ledger itself, per account through a month: AFAS's own count is the second source, not the log (Rule 18.2; critic, 3 Dec 2026).
import { entryLines, postable } from "./afas.js"
import { looksOurs } from "./afas-post.js"

const cents = (n) => Math.round((Number(n) || 0) * 100)
const idOf = (voucher) => String(voucher ?? "").replace(/^R/, "").replace(/~\d+$/, "")

/** rows: Profit_Transactions_Allocated of the administration; a line whose voucher is no ledger entry is someone else's. */
export function compareWithAfas(j, afas, rows, { to, log = { entries: {}, history: [] } }) {
  const end = `${to}-31`
  const expected = new Map()
  const ids = new Set([...Object.keys(log.entries || {}), ...(log.history || []).map((h) => h.id)])
  for (const x of postable(j.entries, afas)) {
    if (x.date > end) continue
    ids.add(x.id)
    for (const l of entryLines(x, afas, new Set())) expected.set(l.AcNr, (expected.get(l.AcNr) || 0) + cents(l.AmDe) - cents(l.AmCr))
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
  return { differences, outside: [...outside].filter(([, n]) => n).map(([k, n]) => ({ key: k, cents: n })).sort((a, b) => a.key.localeCompare(b.key)), matched, note }
}
