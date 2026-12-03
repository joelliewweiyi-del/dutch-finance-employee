// What AFAS holds against what the log says was posted, per period and account: AFAS's own count is the second source (Rule 18.2; spec 3 Dec 2026).
const cents = (n) => Math.round((Number(n) || 0) * 100)
const key = (year, period, account) => `${year}-${String(period).padStart(2, "0")} ${account}`

/** rows: Profit_Transactions_Allocated of the administration; lines without our voucher numbers are someone else's (spec 3 Dec 2026). */
export function compareWithAfas(log, rows) {
  const vouchers = new Set([...Object.values(log.entries).flatMap((p) => p.lines.map((l) => l.BpNr)), ...log.history.map((h) => h.voucher).filter(Boolean)])
  const expected = new Map()
  for (const p of Object.values(log.entries))
    for (const l of p.lines) {
      const k = key(p.date.slice(0, 4), p.date.slice(5, 7), l.AcNr)
      expected.set(k, (expected.get(k) || 0) + cents(l.AmDe) - cents(l.AmCr))
    }
  const actual = new Map()
  const outside = new Map()
  let matched = 0
  for (const r of rows) {
    const k = key(r.Year, r.Period, r.AccountNo)
    const net = cents(r.AmtDebit) - cents(r.AmtCredit)
    if (vouchers.has(String(r.VoucherNo ?? ""))) {
      matched++
      actual.set(k, (actual.get(k) || 0) + net)
    } else {
      const o = `journal ${r.JournalId} ${k}`
      outside.set(o, (outside.get(o) || 0) + net)
    }
  }
  const differences = []
  for (const k of new Set([...expected.keys(), ...actual.keys()])) {
    const want = expected.get(k) || 0
    const got = actual.get(k) || 0
    if (want !== got) differences.push({ key: k, posted: want, afas: got })
  }
  differences.sort((a, b) => a.key.localeCompare(b.key))
  const note = Object.keys(log.entries).length && !matched ? "no AFAS line carries a voucher number from the log: the read connector's VoucherNo is not the BpNr sent, or nothing was booked; check one entry in AFAS by hand" : ""
  return { differences, outside: [...outside].filter(([, n]) => n).map(([k, n]) => ({ key: k, cents: n })).sort((a, b) => a.key.localeCompare(b.key)), matched, note }
}
