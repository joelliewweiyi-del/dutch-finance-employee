# Modules

A module is one finance function: it reads one company's books and says what a person should
know. Every run calls every module for every company. Each module writes its own report to
`reports/<name>.md`, can send messages to the outbox, and gives numbers to the dashboard.

A module never changes the books. That keeps every module safe to add, remove or run twice.

## The built-in modules

| Module | What it finds | From |
|---|---|---|
| `duplicates` | One receipt booked twice (by hand and by another tool, say), so its BTW counts twice: same party, direction and total within 3 days with fewer bank payments than bookings, or the same invoice number and total. Sure only where the bank data covers the dates; in a filed quarter it says to correct the return | bookings, bank lines |
| `subscriptions` | Every cost that comes back on a fixed rhythm (weekly, monthly, quarterly, yearly), what it costs per month now, price changes, series that stopped | bank lines |
| `payables` | Possible double payments (same party, same amount to the cent, within 3 days, fewer invoices than payments); bills late or due within a week | bank lines, bookings |
| `receivables` | Sales invoices not yet paid, and a draft reminder in Dutch or English for each late one. Never sent | bookings, bank lines |
| `claims` | Expense claims: costs a person paid privately, gathered per claim; a claim is paid when a transfer names its id and pays its total to the cent. Costs with `paid_by` and no claim wait for one | bookings, bank lines |
| `pnl` | Profit and loss per month and category, without the BTW the company reclaims. A management view, not the annual accounts | bookings, rules |
| `cash` | The balance now and the known payments in the next 30, 60 and 90 days: bills, invoices, subscriptions, BTW | all of the above |

Switch one off per company in `entity.json`: `"modules": { "pnl": false }`. Settings for a module
go in the same place, for example `"modules": { "payables": { "window_days": 5 } }`.

## Costs not found in the bank

The claims report adds **Not found in the bank** with Date, Counterparty, Description, Amount
and Document, and a total. These are expense bookings without a claim id (including one found
by `claim_pattern`) or `paid_by`, and without any bank line linked by `booking_id`, whatever
its `match_status`. There must be bank data: the booking must be on or after its earliest
date and at least seven days before `coveredUntil`.

These costs have a document but no bank payment. If you paid them privately, set `paid_by`
so they go on a claim. This is a list of possible private payments; it changes no booking,
claim payout or cash calculation. One `info` message gives the count and total and asks
"Paid privately?". Its dismissal key changes when the count or total changes.
`data.candidates_cents` holds the total in whole cents.

## Messages

A message is `{ level, key, text }`.

- `level` is `"act"` for money or a deadline: it goes out every day. `"info"` is housekeeping:
  it goes out on one day a week (`info_day` in `finance.config.json`).
- `key` is stable for the same finding. A person who checked it runs `fm dismiss <company> <key>`
  and it stays silent; the report still lists it.

Write a message for a person who reads it on a phone: the company, what happened, the amount, and
what to do. "Alfa B.V.: Timmerbedrijf was paid 1.325,50 2 times (2026-06-12, 2026-06-12). If that is
one invoice, ask for 1.325,50 back."

## Write your own

A module is a plain object. Put it in a plugin in your books folder:

```js
// <books>/plugins/big-costs.mjs
export default {
  name: "big-costs",
  modules: [
    {
      name: "big-costs",
      title: "Biggest costs",
      run(e, today) {
        const top = e.bookings.filter((b) => b.direction === "expense").sort((a, b) => b.total_cents - a.total_cents).slice(0, 5)
        return {
          messages: [],
          markdown: `# Biggest costs, ${e.config.name}\n\n${top.map((b) => `- ${b.date} ${b.counterparty}: ${(b.total_cents / 100).toFixed(2)}`).join("\n")}`,
          data: { top },
        }
      },
    },
  ],
}
```

List it in `finance.config.json`: `"plugins": ["plugins/big-costs.mjs"]`. The demo company has a
working one: [examples/demo-books/plugins/big-costs.mjs](../examples/demo-books/plugins/big-costs.mjs).

`run(e, today, ctx)` gets:

| Argument | What |
|---|---|
| `e.config` | `entity.json` |
| `e.bank` | bank lines: `{ id, account, date, amount_cents, counterparty, counterparty_iban, description, balance_after_cents, match_status, booking_id }` |
| `e.bookings` | invoices and receipts: `{ id, date, direction, counterparty, invoice_number, total_cents, vat_cents, base_cents, vat_rate, btw_type, category, due_date, documents, status }` |
| `e.rules` | the rules from `rules.csv` |
| `today` | `YYYY-MM-DD` |
| `ctx.coveredUntil` | the day up to which the bank data is complete. Never call something unpaid after this day: it may be paid after the data stops |
| `ctx.settings` | this module's settings from `entity.json` |

Amounts are whole cents, negative for money out. Use the helpers in `src/modules/util.js`.

## Rules for a good module

1. **Silence is the normal result.** Send a message only when a person must act or decide.
2. **Say what you do not know.** Bank data that stops early, sales from before the first bank line,
   a balance the bank lines do not carry: write it in the report, never guess.
3. **Never change the books.** A module reads. Changes go through rules, imports and a person.
4. **Test on invented data, then on real books.** Each test says why the rule matters, so it fails
   when the business logic breaks. See `test/modules.test.js`.
