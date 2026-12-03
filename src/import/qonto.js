// Qonto business accounts, through the public API (v2).
// Field names follow https://api-doc.qonto.com (transactions endpoint). Not yet run against a
// live account: check the first real fetch by hand before trusting it.
import { stableId } from "../store.js"

export function looksLikeQontoJson(text) {
  return /"transactions"\s*:/.test(text) && /"amount_cents"|"side"/.test(text)
}

/** Map Qonto transactions to bank lines. Only completed transactions count. */
export function parseQontoTransactions(json, { iban: ibanOpt = "" } = {}) {
  let iban = ibanOpt
  const data = typeof json === "string" ? JSON.parse(json) : json
  const list = Array.isArray(data) ? data : data.transactions || []
  iban = iban || data.iban || ""
  return list
    .filter((t) => (t.status || "completed") === "completed")
    .map((t) => {
      const cents = t.amount_cents ?? Math.round(Number(t.amount) * 100)
      if (!Number.isInteger(cents)) throw new Error(`Qonto transaction ${t.transaction_id || t.id}: no amount`)
      if (t.currency && t.currency !== "EUR") throw new Error(`Qonto transaction ${t.transaction_id}: currency ${t.currency}`)
      const date = (t.settled_at || t.emitted_at || "").slice(0, 10)
      return {
        id: stableId("bank", "qonto", t.transaction_id || t.id),
        account: iban || t.bank_account_id || "qonto",
        date,
        amount_cents: t.side === "debit" ? -Math.abs(cents) : Math.abs(cents),
        counterparty: t.label || "",
        counterparty_iban: t.transfer?.counterparty_account_number || t.income?.counterparty_account_number || "",
        type: t.operation_type || "",
        description: [t.reference, t.note].filter(Boolean).join(" "),
        balance_after_cents: t.settled_balance_cents ?? null,
        attachment_ids: t.attachment_ids || [],
        vat_cents_qonto: t.vat_amount_cents ?? null,
        source: "qonto",
        qonto_id: t.transaction_id || t.id,
      }
    })
}

/**
 * Fetch every completed transaction for one account between two dates, in Qonto's own shape.
 * Credentials come from the caller (read them from a secret store, never from a file in git).
 */
export async function fetchQontoRaw({ login, secretKey, iban, from, to, fetchImpl = fetch }) {
  if (!login || !secretKey) throw new Error("Qonto: login and secret key are required")
  const all = []
  let page = 1
  for (;;) {
    const q = new URLSearchParams({
      iban,
      "status[]": "completed",
      settled_at_from: `${from}T00:00:00.000Z`,
      settled_at_to: `${to}T23:59:59.999Z`,
      current_page: String(page),
      per_page: "100",
    })
    const res = await fetchImpl(`https://thirdparty.qonto.com/v2/transactions?${q}`, {
      headers: { Authorization: `${login}:${secretKey}`, Accept: "application/json" },
    })
    if (!res.ok) throw new Error(`Qonto: HTTP ${res.status} on page ${page}`)
    const body = await res.json()
    all.push(...(body.transactions || []))
    if (!body.meta?.next_page) break
    page = body.meta.next_page
  }
  return all
}

/** The account's own balance from Qonto, a count that does not see the transactions (Rule 18.2, 3 Dec 2026). Null when Qonto does not give it. */
export async function fetchQontoBalance({ login, secretKey, iban, fetchImpl = fetch, now = () => new Date().toISOString() }) {
  const res = await fetchImpl("https://thirdparty.qonto.com/v2/organization", { headers: { Authorization: `${login}:${secretKey}`, Accept: "application/json" } })
  if (!res.ok) return null
  const acc = ((await res.json()).organization?.bank_accounts || []).find((a) => a.iban === iban)
  return Number.isInteger(acc?.balance_cents) ? { cents: acc.balance_cents, at: now() } : null
}

/** Fetch and map to bank lines. */
export async function fetchQontoTransactions(opts) {
  return parseQontoTransactions({ transactions: await fetchQontoRaw(opts) }, { iban: opts.iban })
}
