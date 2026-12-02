// One HTML page for every company: which return is next, what it comes to, and what a person
// must do before it can be filed. Built from the ledger only; it changes nothing.
import { computeReturn, quarterRange } from "./btw.js"
import { toForm, formatWhole } from "./form.js"
import { formatEUR } from "./money.js"
import { quarterOf, nextQuarter, bankCoveredUntil } from "./watch.js"
import { runModules } from "./modules/index.js"

const DAY = 86400000
const pl = (n, word) => `${n} ${word}${n === 1 ? "" : "s"}`
const days = (a, b) => Math.round((Date.parse(b) - Date.parse(a)) / DAY)

/** The return that needs attention: the oldest unfiled quarter that has ended, else the current one. */
export function focusQuarter(e, today) {
  const filed = e.config.filed || {}
  const first = e.config.start || [...e.bookings, ...e.bank].reduce((m, x) => (x.date && (!m || x.date < m) ? x.date : m), "") || today
  for (let q = quarterOf(first); quarterRange(q).from <= today; q = nextQuarter(q)) {
    if (filed[q]) continue
    if (e.config.start && quarterRange(q).to < e.config.start) continue
    return q
  }
  return quarterOf(today)
}

/** Everything the page shows for one company, as plain data. */
export function entityStatus(e, today) {
  const q = focusQuarter(e, today)
  const { from, to, due } = quarterRange(q)
  const ret = computeReturn(e.bookings, { from, to }, e)
  const filed = e.config.filed || {}

  // Proposed rules, with the open points that approving each one would clear in this quarter.
  const period = e.bookings.filter((b) => b.date >= from && b.date <= to)
  const inQ = new Map(period.map((b) => [b.id, b]))
  const proposedIds = new Set(ret.issues.filter((i) => i.kind === "proposed").map((i) => i.id))
  const openBank = e.bank.filter((l) => !filed[quarterOf(l.date)])
  const rules = e.rules
    .filter((r) => r.status !== "approved")
    .map((r) => {
      const hit = [...proposedIds].map((id) => inQ.get(id)).filter((b) => b && b.rule === `rules.csv:${r.line}`)
      const lines = openBank.filter((l) => l.proposed_rule === `rules.csv:${r.line}`).length
      return { match: r.match, direction: r.direction, btw_type: r.btw_type || r.bank, note: r.note || "", bookings: hit.length, bank_lines: lines, total_cents: hit.reduce((s, b) => s + Math.abs(b.total_cents), 0) }
    })
    .filter((r) => r.bookings || r.bank_lines)
    .sort((a, b) => b.bookings - a.bookings || b.bank_lines - a.bank_lines || b.total_cents - a.total_cents)

  const issueKinds = {}
  for (const i of ret.issues) issueKinds[i.kind] = (issueKinds[i.kind] || 0) + 1

  const missing = openBank.filter((l) => l.match_status === "missing").sort((a, b) => Math.abs(b.amount_cents) - Math.abs(a.amount_cents))
  const matchCounts = {}
  for (const l of openBank) matchCounts[l.match_status || "missing"] = (matchCounts[l.match_status || "missing"] || 0) + 1

  const bankUntil = bankCoveredUntil(e.config, e.bank)
  const quarters = []
  const first = e.config.start || [...e.bookings, ...e.bank].reduce((m, x) => (x.date && (!m || x.date < m) ? x.date : m), "") || today
  for (let k = quarterOf(first); quarterRange(k).from <= today; k = nextQuarter(k)) {
    if (e.config.start && quarterRange(k).to < e.config.start) continue
    const r = quarterRange(k)
    quarters.push({ quarter: k, due: r.due, filed: filed[k] || "", ended: r.to < today, late: !filed[k] && r.due < today })
  }

  return {
    name: e.config.name,
    quarter: q,
    from, to, due,
    days_left: days(today, due),
    ended: to < today,
    final: ret.final,
    booked: period.length,
    ready: ret.final && to < today && bankUntil >= to,
    open_points: ret.issues.length,
    no_document: ret.no_document.count,
    issue_kinds: issueKinds,
    form: toForm(ret),
    "5c_cents": ret["5c"],
    rules,
    unclassified: [...new Set(period.filter((b) => b.status === "unclassified").map((b) => b.counterparty))],
    missing: { count: missing.length, total_cents: missing.reduce((s, l) => s + Math.abs(l.amount_cents), 0), top: missing.slice(0, 6) },
    match_counts: matchCounts,
    bank_until: bankUntil,
    bank_age_days: bankUntil ? days(bankUntil, today) : null,
    quarters,
    money: moneyOf(runModules(e, today, { coveredUntil: bankUntil }), today),
  }
}

/** The figures of the finance modules that the card shows, and their messages for a person. */
function moneyOf(modules, today) {
  const data = Object.fromEntries(modules.map((m) => [m.name, m.data || {}]))
  const lastMonth = new Date(`${today.slice(0, 7)}-15`)
  lastMonth.setMonth(lastMonth.getMonth() - 1)
  const lm = lastMonth.toISOString().slice(0, 7)
  return {
    balance_cents: data.cash?.balance_cents ?? null,
    balance_date: data.cash?.balance_date ?? null,
    balance_stale: data.cash?.stale ?? false,
    net30_cents: data.cash?.net_cents?.[30] ?? null,
    subs_count: data.subscriptions?.running ?? 0,
    subs_monthly_cents: data.subscriptions?.monthly_cents ?? 0,
    double_count: data.payables?.doubles?.length ?? 0,
    double_cents: data.payables?.double_cents ?? 0,
    receivable_cents: data.receivables?.open_cents ?? 0,
    pnl_month: lm,
    pnl_cents: data.pnl?.result_cents?.[lm] ?? null,
    messages: modules.flatMap((m) => m.messages),
    errors: modules.filter((m) => m.error).map((m) => `${m.name}: ${m.error}`),
  }
}

const esc = (s) => String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c])
const date = (d) => (d ? new Date(d + "T00:00:00Z").toLocaleDateString("en-GB", { day: "numeric", month: "short", year: "numeric", timeZone: "UTC" }) : "")

const KIND_TEXT = {
  proposed: "BTW type proposed, not approved",
  not_approved: "booking not approved",
  unclassified: "no BTW type",
  no_document: "no invoice or receipt",
  currency: "amount not in EUR",
  sum: "amounts do not add up",
  rate: "BTW rate unclear",
  vat_on_exempt: "BTW on an exempt booking",
  bad_type: "wrong BTW type",
  import_warning: "import warning",
}

/** The steps a person takes, most urgent first. Each says what to do and how. */
export function todo(s, dir) {
  const out = []
  if (s.bank_age_days === null) out.push({ level: "act", text: "No bank data yet.", how: `Drop a bank statement in ${dir}/inbox, then run fm run.` })
  else if (s.ended && s.bank_until < s.to)
    out.push({ level: "act", text: `Bank data stops on ${date(s.bank_until)}, before ${s.quarter} ended.`, how: `Drop the statement up to ${date(s.to)} in ${dir}/inbox.` })
  if (s.rules.length) {
    const points = s.rules.reduce((n, r) => n + r.bookings, 0)
    const lines = s.rules.reduce((n, r) => n + r.bank_lines, 0)
    const clears = [points && pl(points, "open point"), lines && `${pl(lines, "bank line")} waiting for a receipt`].filter(Boolean).join(" and ")
    out.push({
      level: "act",
      text: `Approve ${pl(s.rules.length, "rule")}. That clears ${clears}.`,
      how: `Check each rule below, then: fm approve ${dir} "<match>"`,
    })
  }
  if (s.unclassified.length) out.push({ level: "act", text: `${pl(s.unclassified.length, "supplier or customer")} without a BTW rule: ${s.unclassified.slice(0, 5).join(", ")}.`, how: `Add a line to ${dir}/rules.csv.` })
  if (s.missing.count) out.push({ level: s.ended ? "act" : "info", text: `${pl(s.missing.count, "bank line")} without a receipt, ${formatEUR(s.missing.total_cents)} in total.`, how: "Find the invoice and drop it in the inbox, or add an ignore rule if none exists." })
  const other = Object.entries(s.issue_kinds).filter(([k]) => k !== "proposed" && k !== "unclassified").reduce((n, [, c]) => n + c, 0)
  if (other) out.push({ level: s.ended ? "act" : "info", text: `Check ${pl(other, "booking")} with an open point in ${s.quarter}.`, how: `Each one is listed in ${dir}/reports/btw-${s.quarter}.md` })
  const late = s.quarters.filter((q) => q.late)
  for (const q of late) out.push({ level: "act", text: `${q.quarter} was due ${date(q.due)} and is not marked filed.`, how: `If it is filed: fm filed ${dir} ${q.quarter} --date YYYY-MM-DD` })
  if (s.ready) out.push({ level: "act", text: `${s.quarter} is ready. File it before ${date(s.due)}.`, how: `Type the figures from the form table into Mijn Belastingdienst Zakelijk, then: fm filed ${dir} ${s.quarter} --date YYYY-MM-DD` })
  return out
}

function card(s, dir) {
  const sofar = s.ready ? "" : " so far (draft)"
  const money = !s.booked ? [`nothing booked yet for ${s.quarter}`, "—"] : s["5c_cents"] >= 0 ? ["to pay" + sofar, formatEUR(s["5c_cents"])] : ["to reclaim" + sofar, formatEUR(-s["5c_cents"])]
  const state = (s.ready ? `<span class="chip ok">Ready to file</span>` : !s.ended ? `<span class="chip">Quarter still running${s.open_points ? ` · ${s.open_points} open point${s.open_points === 1 ? "" : "s"}` : ""}</span>` : s.final ? `<span class="chip warn">Draft, bank data incomplete</span>` : `<span class="chip warn">Draft, cannot file yet · ${s.open_points} open point${s.open_points === 1 ? "" : "s"}</span>`) + (s.no_document ? ` <span class="chip warn">${s.no_document} paid without a document</span>` : "")
  const when = !s.ended ? `quarter runs until ${date(s.to)}` : s.days_left < 0 ? `<b class="bad">${-s.days_left} days late</b>` : `${s.days_left} days left`
  const fresh = s.bank_age_days === null ? `<span class="chip bad">no bank data</span>` : `<span class="chip ${s.bank_age_days <= 7 ? "ok" : s.bank_age_days <= 31 ? "warn" : "bad"}">bank data until ${date(s.bank_until)}</span>`

  const steps = todo(s, dir)
  const stepsHtml = steps.length
    ? `<ol class="steps">${steps.map((t) => `<li class="${t.level}"><div>${esc(t.text)}</div><code>${esc(t.how)}</code></li>`).join("")}</ol>`
    : `<p class="muted">Nothing to do.</p>`

  const formRows = s.form.rows.map((r) => `<tr><td>${r.rubriek}</td><td>${formatWhole(r.omzet)}</td><td>${r.btw === null ? "" : formatWhole(r.btw)}</td></tr>`).join("")
  const form = `<table class="form"><thead><tr><th>Rubriek</th><th>Omzet €</th><th>BTW €</th></tr></thead><tbody>${formRows}
    <tr class="sub"><td>5a</td><td></td><td>${formatWhole(s.form["5a"])}</td></tr>
    <tr class="sub"><td>5b</td><td></td><td>${formatWhole(s.form["5b"])}</td></tr>
    <tr class="tot"><td>5c</td><td></td><td>${formatWhole(s.form["5c"])}</td></tr></tbody></table>`

  const causes = []
  if (s.ended && s.bank_until < s.to) causes.push(s.bank_until ? `<li><b>Bank data ends ${date(s.bank_until)}</b>, before the quarter ended</li>` : `<li><b>No bank data</b> yet</li>`)
  if (!s.booked) causes.push(`<li><b>No invoices or receipts</b> booked for ${s.quarter} yet</li>`)
  const kinds = causes.join("") + Object.entries(s.issue_kinds).sort((a, b) => b[1] - a[1]).map(([k, n]) => `<li><b>${pl(n, "booking")}</b>: ${esc(KIND_TEXT[k] || k)}</li>`).join("")

  const rules = s.rules.map((r) => `<li><div><b>${esc(r.match)}</b> <span class="chip">${esc(r.btw_type)}</span> <span class="muted">${[r.bookings && `${r.bookings} booking${r.bookings === 1 ? "" : "s"}`, r.bank_lines && `${r.bank_lines} bank line${r.bank_lines === 1 ? "" : "s"}`].filter(Boolean).join(", ")}</span></div><div class="muted small">${esc(r.note)}</div></li>`).join("")

  const total = Object.values(s.match_counts).reduce((a, b) => a + b, 0)
  const order = [["matched", "receipt found"], ["aggregate", "covered by a payout booking"], ["ignored", "needs no receipt"], ["attached", "receipt in the bank app"], ["missing", "no receipt"]]
  const bar = total
    ? `<div class="bar">${order.filter(([k]) => s.match_counts[k]).map(([k]) => `<span class="${k}" style="flex:${s.match_counts[k]}" title="${s.match_counts[k]} ${k}"></span>`).join("")}</div>
       <div class="legend">${order.filter(([k]) => s.match_counts[k]).map(([k, t]) => `<span><i class="${k}"></i>${s.match_counts[k]} ${t}</span>`).join("")}</div>`
    : `<p class="muted">No bank lines in open quarters.</p>`
  const missingTop = s.missing.top.map((l) => `<tr><td>${date(l.date)}</td><td>${esc(l.counterparty)}</td><td class="num">${formatEUR(l.amount_cents)}</td></tr>`).join("")

  const timeline = s.quarters.map((q) => `<span class="q ${q.filed ? "filed" : q.late ? "late" : q.quarter === s.quarter ? "now" : "open"}" title="${q.filed ? `filed ${esc(q.filed)}` : `due ${q.due}`}">${q.quarter.replace(/^\d{2}/, "'")}</span>`).join("")

  const m = s.money
  const tile = (label, big, sub, cls = "") => `<div class="tile ${cls}"><div class="label">${label}</div><div class="mid">${big}</div><div class="muted small">${sub}</div></div>`
  const moneyRow = `<div class="money">
    ${tile(m.balance_stale ? `Cash on ${date(m.balance_date)}` : "Cash now", m.balance_cents == null ? "unknown" : `€ ${formatEUR(m.balance_cents)}`, m.balance_cents == null ? "no balance in the bank lines" : m.balance_stale ? "the bank data stops there; today unknown" : `known in and out, 30 days: € ${formatEUR(m.net30_cents)}`)}
    ${tile("Subscriptions", `€ ${formatEUR(m.subs_monthly_cents)}<span class="muted small"> / month</span>`, pl(m.subs_count, "running series"))}
    ${tile("Paid twice?", m.double_count ? `€ ${formatEUR(m.double_cents)}` : "none", m.double_count ? `${pl(m.double_count, "pair")} to check` : "no same-day doubles", m.double_count ? "alert" : "")}
    ${tile(`Result ${m.pnl_month}`, m.pnl_cents == null ? "—" : `€ ${formatEUR(m.pnl_cents)}`, `open sales invoices: € ${formatEUR(m.receivable_cents)}`)}
  </div>${m.messages.length ? `<ul class="alerts">${m.messages.map((x) => `<li class="${x.level}">${esc(x.text.replace(`${s.name}: `, ""))}</li>`).join("")}</ul>` : ""}${m.errors.length ? `<p class="bad small">${esc(m.errors.join("; "))}</p>` : ""}
  <p class="muted small">Details in reports/: subscriptions.md, payables.md, receivables.md, pnl.md, cash.md.</p>`

  return `<section class="card">
  <header><h2>${esc(s.name)}</h2>${fresh}</header>
  <div class="timeline">${timeline}</div>
  <div class="top3">
    <div class="tile"><div class="label">Next return</div><div class="big">${s.quarter}</div><div class="muted">due ${date(s.due)} · ${when}</div></div>
    <div class="tile"><div class="label">${money[0]}</div><div class="big">${money[1] === "—" ? "—" : `€ ${money[1]}`}</div><div>${state}</div></div>
    <div class="todo"><h3>What to do</h3>${stepsHtml}</div>
  </div>
  <div class="cols3">
    <div><h3>The form, in whole euros</h3>${form}<p class="muted small">Rounded in your favour, as the Belastingdienst allows.</p></div>
    <div><h3>Why it is still a draft</h3>${kinds ? `<ul class="kinds">${kinds}</ul>` : `<p class="muted">No open points.</p>`}
      ${rules ? `<h3>Rules waiting for your yes</h3><ul class="rules">${rules}</ul>` : ""}</div>
    <div><h3>Bank lines and receipts</h3>${bar}
      ${missingTop ? `<table class="nores"><thead><tr><th colspan="3">Largest lines without a receipt</th></tr></thead><tbody>${missingTop}</tbody></table>` : ""}</div>
  </div>
  <h3>The money</h3>
  ${moneyRow}
</section>`
}

/** entities: [{ dir, label, e }] where e is a loaded entity, or null when the folder is not set up. */
export function renderDashboard(entities, today) {
  const cards = entities.map(({ dir, label, e }) =>
    e ? card(entityStatus(e, today), dir) : `<section class="card empty"><header><h2>${esc(label || dir)}</h2><span class="chip">not set up</span><span class="muted">No entity.json yet. Start with <code>fm init ${esc(dir)} --name "…"</code></span></header></section>`,
  )
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><title>Books · ${today}</title><meta name="viewport" content="width=device-width,initial-scale=1">
<style>
:root{--ink:#14161a;--mute:#6b7280;--line:#e6e8ec;--bg:#f6f7f9;--ok:#16a34a;--okb:#e8f6ee;--warn:#b45309;--warnb:#fdf3e2;--bad:#dc2626;--badb:#fdeaea;--acc:#2f5bea}
*{box-sizing:border-box}body{margin:0;background:var(--bg);color:var(--ink);font:14px/1.45 system-ui,-apple-system,"Segoe UI",sans-serif}
main{max-width:1180px;margin:0 auto;padding:28px 24px 60px}h1{font-size:22px;margin:0 0 4px}h2{font-size:18px;margin:0}h3{font-size:12px;text-transform:uppercase;letter-spacing:.06em;color:var(--mute);margin:22px 0 8px}
.top{display:flex;justify-content:space-between;align-items:baseline;margin-bottom:18px}.muted{color:var(--mute)}.small{font-size:12px}
.grid{display:grid;gap:18px}
.card{background:#fff;border:1px solid var(--line);border-radius:14px;padding:20px 22px}.card.empty{opacity:.8;padding:14px 22px}.card.empty header{justify-content:flex-start;gap:14px}
.card header{display:flex;justify-content:space-between;align-items:center;gap:10px}
.chip{display:inline-block;font-size:12px;padding:2px 9px;border-radius:999px;background:#eef0f3;color:var(--mute);white-space:nowrap}.chip.ok{background:var(--okb);color:var(--ok)}.chip.warn{background:var(--warnb);color:var(--warn)}.chip.bad{background:var(--badb);color:var(--bad)}
.bad{color:var(--bad)}
.timeline{display:flex;gap:4px;margin:12px 0 4px;flex-wrap:wrap}.q{font-size:11px;padding:2px 7px;border-radius:6px;border:1px solid var(--line);color:var(--mute)}.q.filed{background:var(--okb);color:var(--ok);border-color:transparent}.q.filed::after{content:" ✓"}.q.late{background:var(--badb);color:var(--bad);border-color:transparent}.q.now{border-color:var(--acc);color:var(--acc);font-weight:600}
.top3{display:grid;grid-template-columns:230px 290px 1fr;gap:14px;margin-top:12px;align-items:start}.tile{background:var(--bg);border-radius:10px;padding:12px 14px;min-height:100%}.todo h3{margin-top:0}.label{font-size:12px;color:var(--mute)}.big{font-size:26px;font-weight:650;letter-spacing:-.01em;margin:2px 0}
.steps{margin:0;padding:0;list-style:none;counter-reset:s}.steps li:first-child{background:#eef2fe;font-weight:600}.steps li:first-child code{font-weight:400}.steps li{counter-increment:s;position:relative;padding:8px 10px 8px 38px;border-radius:8px;margin-bottom:6px;background:var(--bg)}.steps li::before{content:counter(s);position:absolute;left:10px;top:8px;width:20px;height:20px;border-radius:50%;background:var(--ink);color:#fff;font-size:12px;text-align:center;line-height:20px}.steps li.info::before{background:#9ca3af}
.steps code,td code{font:12px ui-monospace,Consolas,monospace;color:var(--acc);word-break:break-all}
.cols3{display:grid;grid-template-columns:1fr 1.2fr 1.2fr;gap:26px}
table{border-collapse:collapse;width:100%}th{font-size:11px;color:var(--mute);text-align:left;font-weight:600;padding:4px 6px;border-bottom:1px solid var(--line)}td{padding:4px 6px;border-bottom:1px solid var(--line)}
.form td:nth-child(n+2),.form th:nth-child(n+2),.num{text-align:right;font-variant-numeric:tabular-nums}.form tr.sub td{color:var(--mute)}.form tr.tot td{font-weight:700;border-bottom:0}
.kinds{margin:0;padding-left:18px}.rules{list-style:none;margin:0;padding:0}.rules li{padding:6px 0;border-bottom:1px solid var(--line)}
.bar{display:flex;height:12px;border-radius:6px;overflow:hidden;gap:2px}.bar span,.legend i{background:#ccc}.legend{display:flex;flex-wrap:wrap;gap:12px;margin:6px 0 10px;font-size:12px;color:var(--mute)}.legend i{display:inline-block;width:10px;height:10px;border-radius:3px;margin-right:5px;vertical-align:-1px}
.matched{background:var(--ok)!important}.aggregate{background:#60a5fa!important}.ignored{background:#cbd5e1!important}.attached{background:#a3e635!important}.missing{background:var(--bad)!important}
table.nores{margin-top:4px}
.money{display:grid;grid-template-columns:repeat(4,1fr);gap:12px}.mid{font-size:20px;font-weight:650;margin:2px 0;font-variant-numeric:tabular-nums}.tile.alert{background:var(--warnb)}.tile.alert .mid{color:var(--warn)}
.alerts{margin:10px 0 0;padding:0;list-style:none}.alerts li{padding:6px 10px;border-radius:8px;margin-bottom:4px;background:var(--bg);font-size:13px}.alerts li.act{background:var(--warnb)}
</style></head><body><main>
<div class="top"><div><h1>Books</h1><div class="muted">Built ${date(today)} from the ledgers. Nothing here is filed or sent by the machine.</div></div></div>
<div class="grid">${cards.join("\n")}</div>
</main></body></html>`
}
