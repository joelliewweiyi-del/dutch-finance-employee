// AFAS Profit REST: UpdateConnector POST and GetConnector reads, with the token from the environment (never from a file in git).
const PAGE = 1000

export function afasClient({ env = process.env.FM_AFAS_ENV, token = process.env.FM_AFAS_TOKEN, fetchImpl = fetch } = {}) {
  if (!env || !token) throw new Error("AFAS: FM_AFAS_ENV (the environment number, e.g. 12345) and FM_AFAS_TOKEN (the app connector token of this administration) are not set. Load both from 1Password with op run, then run again.")
  const digits = String(env).replace(/[^0-9]/g, "")
  const base = `https://${digits}.rest.afas.online/profitrestservices`
  const headers = { Authorization: `AfasToken ${Buffer.from(token, "utf8").toString("base64")}`, Accept: "application/json", "Accept-Language": "nl-nl" }
  // AFAS refused, and booked nothing, only on a 4xx or on its own error body; a gateway's 502/503/504 may follow a booking (second critic, 3 Dec 2026).
  const refusal = async (res, what) => {
    let detail = ""
    let afasBody = false
    try {
      const body = await res.json()
      detail = body.externalMessage || body.message || ""
      afasBody = Boolean(body.externalMessage || body.profitLogReference)
    } catch {}
    const refused = (res.status >= 400 && res.status < 500) || (res.status === 500 && afasBody)
    const fix = res.status === 401 || res.status === 403 ? "the token is wrong or lacks this connector: ask the AFAS administrator to check the app connector" : res.status >= 500 ? "AFAS refused it; read the message, fix the entry, the codes or ledger.afas.closed_through, then run again" : "check the request"
    return Object.assign(new Error(`AFAS ${what}: HTTP ${res.status}${detail ? ` (${detail})` : ""}; ${refused ? fix : "no answer from AFAS itself"}`), { refused })
  }
  return {
    async post(connector, body) {
      const res = await fetchImpl(`${base}/connectors/${connector}`, { method: "POST", headers: { ...headers, "Content-Type": "application/json" }, body: JSON.stringify(body) })
      if (!res.ok) throw await refusal(res, `POST ${connector}`)
      try {
        return await res.json()
      } catch {
        return {}
      }
    },
    /** Every row of a GetConnector, with filters { field: value } (equal); a sort keeps paging stable (critic, 3 Dec 2026). */
    async rows(connector, filters = {}, { orderBy = [] } = {}) {
      const keys = Object.keys(filters)
      const q = [
        ...(keys.length ? [`filterfieldids=${keys.join(",")}`, `filtervalues=${keys.map((k) => encodeURIComponent(filters[k])).join(",")}`, `operatortypes=${keys.map(() => 1).join(",")}`] : []),
        ...(orderBy.length ? [`orderbyfieldids=${orderBy.join(",")}`] : []),
      ].join("&")
      const out = []
      for (let skip = 0; ; skip += PAGE) {
        const res = await fetchImpl(`${base}/connectors/${connector}?${q ? `${q}&` : ""}skip=${skip}&take=${PAGE}`, { headers })
        if (!res.ok) throw await refusal(res, `GET ${connector}`)
        const rows = (await res.json()).rows || []
        out.push(...rows)
        if (rows.length < PAGE) return out
      }
    },
  }
}
