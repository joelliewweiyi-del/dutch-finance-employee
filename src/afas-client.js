// AFAS Profit REST: UpdateConnector POST and GetConnector reads, with the token from the environment (never from a file in git).
const PAGE = 1000

export function afasClient({ env = process.env.FM_AFAS_ENV, token = process.env.FM_AFAS_TOKEN, fetchImpl = fetch } = {}) {
  if (!env || !token) throw new Error("AFAS: FM_AFAS_ENV (the environment number, e.g. 12345) and FM_AFAS_TOKEN (the app connector token of this administration) are not set. Load both from 1Password with op run, then run again.")
  const digits = String(env).replace(/[^0-9]/g, "")
  const base = `https://${digits}.rest.afas.online/profitrestservices`
  const headers = { Authorization: `AfasToken ${Buffer.from(token, "utf8").toString("base64")}`, Accept: "application/json", "Accept-Language": "nl-nl" }
  const fail = async (res, what) => {
    let detail = ""
    try {
      const body = await res.json()
      detail = body.externalMessage || body.message || ""
    } catch {}
    const fix = res.status === 401 || res.status === 403 ? "the token is wrong or lacks this connector: ask the AFAS administrator to check the app connector" : res.status >= 500 ? "AFAS refused it; read the message, fix the entry or the codes, then run again" : "check the request"
    return new Error(`AFAS ${what}: HTTP ${res.status}${detail ? ` (${detail})` : ""}; ${fix}`)
  }
  return {
    async post(connector, body) {
      const res = await fetchImpl(`${base}/connectors/${connector}`, { method: "POST", headers: { ...headers, "Content-Type": "application/json" }, body: JSON.stringify(body) })
      if (!res.ok) throw await fail(res, `POST ${connector}`)
      return res.json()
    },
    /** Every row of a GetConnector, with filters { field: value } (operator 1, equal). */
    async rows(connector, filters = {}) {
      const keys = Object.keys(filters)
      const q = keys.length ? `filterfieldids=${keys.join(",")}&filtervalues=${keys.map((k) => encodeURIComponent(filters[k])).join(",")}&operatortypes=${keys.map(() => 1).join(",")}&` : ""
      const out = []
      for (let skip = 0; ; skip += PAGE) {
        const res = await fetchImpl(`${base}/connectors/${connector}?${q}skip=${skip}&take=${PAGE}`, { headers })
        if (!res.ok) throw await fail(res, `GET ${connector}`)
        const rows = (await res.json()).rows || []
        out.push(...rows)
        if (rows.length < PAGE) return out
      }
    },
  }
}
