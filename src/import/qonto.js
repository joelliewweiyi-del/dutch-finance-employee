// Qonto business accounts, through the public API (v2).
// Field names follow https://api-doc.qonto.com (transactions endpoint). Not yet run against a
// live account: check the first real fetch by hand before trusting it.
import path from "node:path"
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

// The types the reader takes: the vision model reads PDF, JPEG and PNG (model.js), read.js reads text.
// Anything else would sit in documents/ unread, so it is not downloaded.
const ATTACHMENT_TYPES = { ".pdf": "application/pdf", ".jpg": "image/jpeg", ".jpeg": "image/jpeg", ".png": "image/png", ".txt": "text/plain" }

/**
 * Download one attachment (a receipt or invoice on a transaction). Qonto answers with a short-lived
 * presigned link to its file store; that link is fetched without our key, which must never leave
 * for another host. Returns { id, fileName, contentType, ext, bytes }, or { id, skipped } for a type
 * the reader cannot read.
 */
export async function fetchQontoAttachment({ login, secretKey, id, fetchImpl = fetch, maxBytes = 25 * 1024 * 1024 }) {
  if (!login || !secretKey) throw new Error("Qonto: login and secret key are required")
  if (!id) throw new Error("Qonto attachment: no id")
  const res = await fetchImpl(`https://thirdparty.qonto.com/v2/attachments/${encodeURIComponent(id)}`, {
    headers: { Authorization: `${login}:${secretKey}`, Accept: "application/json" },
  })
  if (!res.ok) throw new Error(`Qonto attachment ${id}: HTTP ${res.status}`)
  const a = (await res.json()).attachment
  if (!a?.url) throw new Error(`Qonto attachment ${id}: no download link in Qonto's answer`)
  let url
  try {
    url = new URL(a.url)
  } catch {
    throw new Error(`Qonto attachment ${id}: the download link is not a URL`)
  }
  if (url.protocol !== "https:") throw new Error(`Qonto attachment ${id}: refused a download link over ${url.protocol} (only https)`)
  if (url.username || url.password) throw new Error(`Qonto attachment ${id}: refused a download link with a user name or password in it`)
  const host = url.hostname.toLowerCase().replace(/\.$/, "").replace(/^\[|\]$/g, "")
  if (host === "localhost" || host.endsWith(".localhost") || /^127\./.test(host) || host === "0.0.0.0" || host === "::1" || host === "::" || /^::ffff:(7f[0-9a-f]{2}:|0:0$)/.test(host)) {
    throw new Error(`Qonto attachment ${id}: refused a download link to this machine (${url.hostname})`)
  }
  const fileName = a.file_name || ""
  const contentType = String(a.file_content_type || "").split(";")[0].trim().toLowerCase()
  const named = path.extname(fileName).toLowerCase()
  const ext = ATTACHMENT_TYPES[named] ? named : Object.keys(ATTACHMENT_TYPES).find((x) => ATTACHMENT_TYPES[x] === contentType)
  if (!ext) return { id, skipped: "unsupported type", fileName, contentType }
  if (Number(a.file_size) > maxBytes) throw new Error(`Qonto attachment ${id}: ${a.file_size} bytes, over the limit of ${maxBytes}`)
  const file = await fetchImpl(url.href, { redirect: "error" })
  if (file.redirected) throw new Error(`Qonto attachment ${id}: refused a redirect on the download link`)
  if (!file.ok) throw new Error(`Qonto attachment ${id}: HTTP ${file.status} on the download link`)
  const bytes = Buffer.from(await file.arrayBuffer())
  if (!bytes.length) throw new Error(`Qonto attachment ${id}: the download was empty`)
  if (bytes.length > maxBytes) throw new Error(`Qonto attachment ${id}: ${bytes.length} bytes, over the limit of ${maxBytes}`)
  return { id, fileName, contentType, ext, bytes }
}
