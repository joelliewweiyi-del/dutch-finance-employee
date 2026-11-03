// Subscriptions: every cost that comes back on a fixed rhythm, what it costs per month, and when
// its price changed. Found in the bank lines alone, so it works before any invoice is booked.
//
// A series is three or more debits to one counterparty with about the same amount (within 15%
// of the series' middle amount) and a steady interval (two thirds of the gaps fit the cadence).
// One counterparty can run two series: a web host bills a website and a domain separately.
import { days, addDays, eur, partyKey, partyName, median, table } from "./util.js"

const CADENCES = [
  { name: "weekly", min: 5, max: 9, perMonth: 52 / 12 },
  { name: "monthly", min: 25, max: 35, perMonth: 1 },
  { name: "quarterly", min: 80, max: 100, perMonth: 1 / 3 },
  { name: "yearly", min: 350, max: 380, perMonth: 1 / 12 },
]

/** Split one counterparty's debits into groups of similar amounts. */
function amountGroups(lines) {
  const groups = []
  for (const l of [...lines].sort((a, b) => Math.abs(a.amount_cents) - Math.abs(b.amount_cents))) {
    const a = Math.abs(l.amount_cents)
    const g = groups.find((x) => Math.abs(a - x.center) <= x.center * 0.15)
    if (g) {
      g.lines.push(l)
      g.center = median(g.lines.map((x) => Math.abs(x.amount_cents)))
    } else groups.push({ center: a, lines: [l] })
  }
  return groups
}

/** The cadence of a group of dates, or null when the rhythm is not steady. */
export function cadenceOf(dates) {
  const sorted = [...dates].sort()
  const gaps = sorted.slice(1).map((d, i) => days(sorted[i], d)).filter((g) => g > 0)
  if (gaps.length < 2) return null
  const mid = median(gaps)
  const c = CADENCES.find((x) => mid >= x.min && mid <= x.max)
  if (!c) return null
  const fit = gaps.filter((g) => g >= c.min * 0.7 && g <= c.max * 1.3).length
  return fit / gaps.length >= 2 / 3 ? { ...c, gap: mid } : null
}

export function findSubscriptions(bank) {
  const byParty = new Map()
  for (const l of bank) {
    if (l.amount_cents >= 0) continue
    const k = partyKey(l.counterparty)
    if (!k) continue
    if (!byParty.has(k)) byParty.set(k, [])
    byParty.get(k).push(l)
  }
  const out = []
  for (const lines of byParty.values()) {
    for (const g of amountGroups(lines)) {
      if (g.lines.length < 3) continue
      const dated = [...g.lines].sort((a, b) => (a.date < b.date ? -1 : 1))
      const c = cadenceOf(dated.map((l) => l.date))
      if (!c) continue
      const last = dated[dated.length - 1]
      // The last price change: the newest payment whose amount differs from the current one.
      let i = dated.length - 1
      while (i > 0 && dated[i - 1].amount_cents === last.amount_cents) i--
      const changed = i > 0 ? { from_cents: Math.abs(dated[i - 1].amount_cents), date: dated[i].date } : null
      const card = (last.description || "").match(/Card sequence no\.:\s*(\d+)/i)?.[1] || ""
      out.push({
        counterparty: partyName(last.counterparty),
        cadence: c.name,
        count: dated.length,
        amount_cents: Math.abs(last.amount_cents),
        // What it costs now: the latest amount, per month.
        monthly_cents: Math.round(Math.abs(last.amount_cents) * c.perMonth),
        first: dated[0].date,
        last: last.date,
        next: addDays(last.date, c.gap),
        changed,
        account: last.account,
        card,
      })
    }
  }
  return out.sort((a, b) => b.monthly_cents - a.monthly_cents)
}

export default {
  name: "subscriptions",
  title: "Subscriptions",
  run(e, today, { coveredUntil }) {
    const subs = findSubscriptions(e.bank)
    const until = coveredUntil || today
    const messages = []
    for (const s of subs) {
      if (!s.changed) continue
      const diff = s.amount_cents - s.changed.from_cents
      // A change of at least 1 euro and 2% is a price change; a few cents of currency is not.
      // It is news for 45 days; after that it is in the report only.
      if (Math.abs(diff) >= 100 && Math.abs(diff) >= s.changed.from_cents * 0.02 && days(s.changed.date, today) <= 45)
        messages.push({ level: "info", key: `subscriptions:price:${partyKey(s.counterparty)}:${s.changed.date}`, text: `${e.config.name}: ${s.counterparty} costs ${eur(s.amount_cents)} ${s.cadence} since ${s.changed.date}, was ${eur(s.changed.from_cents)}` })
    }
    // A series that should have come again but did not: cancelled, or paid from another account.
    const stopped = subs.filter((s) => days(s.next, until) > 10)
    const live = subs.filter((s) => !stopped.includes(s))
    const total = live.reduce((t, s) => t + s.monthly_cents, 0)
    const rows = live.map((s) => [s.counterparty, s.cadence, eur(s.amount_cents), eur(s.monthly_cents), s.last, s.next, s.changed ? `was ${eur(s.changed.from_cents)} until ${s.changed.date}` : "", s.card ? `card ${s.card}` : s.account])
    const markdown = [
      `# Subscriptions, ${e.config.name}`,
      "",
      live.length ? `${live.length} running, together about **${eur(total)} a month**. Found in the bank lines up to ${until}.` : `No recurring costs found in the bank lines up to ${until}.`,
      "",
      table(["Counterparty", "Every", "Last amount", "Per month", "Last paid", "Next expected", "Change", "Paid from"], rows),
      stopped.length ? `\n## Stopped or late\n\n${table(["Counterparty", "Every", "Last paid", "Was expected"], stopped.map((s) => [s.counterparty, s.cadence, s.last, s.next]))}` : "",
      "",
      "A series is three or more payments to one party, about the same amount, on a steady rhythm.",
    ].join("\n")
    return { messages, markdown, data: { running: live.length, monthly_cents: total, subscriptions: live, stopped } }
  },
}

