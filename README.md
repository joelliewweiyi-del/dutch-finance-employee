# dutch-finance-employee

A finance employee for small Dutch companies that does the prep work and never signs: it books, matches and computes, and a person files and pays. Formerly `filing-machine`; the command is still `fm`.

Dutch BTW bookkeeping for small companies, as plain files. Bank statements and invoices go in.
The figures for the quarterly *aangifte omzetbelasting* come out, per rubriek, with every number
traced to a document.

It is a command-line tool with no dependencies and no database. A company's books are a folder:
JSON Lines for the ledger, a CSV of rules, and the documents themselves. Put the folder in git
and you have a seven-year audit trail with dates and diffs.

> **Status: early.** It reproduces a real, filed quarter to the cent and its own tests pass, but
> only one company has used it so far. Check every return yourself before you file. This is not
> tax advice.

## What it does

1. **Imports** ING business statements (CSV or PDF), Qonto transactions (API or JSON),
   bookings typed as CSV, and TaxHacker database dumps.
2. **Classifies** each invoice for BTW from a rules file: one line per counterparty.
3. **Matches** each bank line to its invoice or receipt, so you see which payments still lack a
   document.
4. **Computes** the return in whole cents: rubrieken 1a, 1b, 1c, 1e, 2a, 3b, 4a, 4b, 5a, 5b, 5c.
5. **Watches** for a deadline 14 days away, an unpaid client invoice, receipts that are missing
   after 7 days, and a balance lower than the BTW owed.

It never files, pays or sends anything. A person does that.

## Quick start

Needs Node 20 or later. For PDF statements, also `npm i -g @firecrawl/pdf-inspector`.

```sh
node bin/fm.js init books/acme --name "Acme B.V." --btw NL000000000B01 --start 2026-01-01
cp ~/Downloads/NL00INGB0000000000_2026-07-01_2026-09-30.csv books/acme/inbox/
cp my-invoices.csv books/acme/inbox/
node bin/fm.js run books/acme
node bin/fm.js report books/acme --quarter 2026-Q3
```

`run` imports everything in `inbox/`, moves what it read to `inbox/done/`, and leaves a file it
cannot read where it is. It then classifies, matches, writes `reports/btw-<quarter>.md` for this
quarter and the last, and prints the watch list as JSON. Running it twice changes nothing.

```sh
node bin/fm.js dashboard books/acme books/other --out books.html   # one page for all companies
node bin/fm.js approve books/acme "Cloudco"                         # you checked this rule
node bin/fm.js filed books/acme 2026-Q3 --date 2026-10-28           # you filed the return
```

The dashboard shows, per company, the next return, the amount so far, the form in whole euros,
and the steps that block filing. It says "ready to file" only when the quarter is over, no point
is open, and the bank data reaches the last day of the quarter. The reports say the same.

## Beyond the return

Every run also writes a report per finance function, for every company:

| Module | What it tells you |
|---|---|
| Duplicate bookings | one receipt booked twice, whose BTW would count twice |
| Subscriptions | every recurring cost, what it costs per month now, price changes |
| Payables | possible double payments, bills late or due this week |
| Receivables | unpaid sales invoices, with a draft reminder for each late one |
| Expense claims | costs paid privately, gathered per claim, and whether the claim was paid back |
| Profit and loss | per month and category, without reclaimable BTW |
| Cash | the balance now and the known payments in the next 30, 60 and 90 days |

Add your own in a few lines: [docs/modules.md](docs/modules.md).

## The agent

`fm agent run <books>` runs all of the above every morning over a folder of companies. It places
each document from one intake folder with the right company, reads new invoices with a model,
has a second judge (Jev) check every read, proposes rules, and writes to you only when something
needs you. You approve on a local review screen, each document next to what was read. It never
approves its own work. Your own steps plug in without changing this code.
See [docs/agent.md](docs/agent.md) and [docs/architecture.md](docs/architecture.md), and try it
on the invented company in [examples/demo-books](examples/demo-books/README.md).

## The company folder

| Path | What |
|---|---|
| `entity.json` | name, KvK, BTW id, start date, accounts, and `filed` quarters |
| `rules.csv` | how each counterparty is treated |
| `ledger/bank.jsonl` | bank lines, one per line, sorted for stable diffs |
| `ledger/bookings.jsonl` | invoices and receipts with their BTW type |
| `inbox/` | drop files here |
| `documents/` | the invoices and receipts |
| `reports/` | the generated returns |

## Bookings CSV

```csv
date,direction,counterparty,description,invoice_number,total,vat,vat_rate,btw_type,document,due_date
2026-09-01,income,Klant BV,Advies,2026-001,"1210,00","210,00",21,binnenland,documents/2026-001.pdf,2026-09-30
2026-09-05,expense,Cloudco Inc,Hosting,CC-9,"20,00",0,,,documents/cc-9.pdf,
```

`total` includes BTW. Leave `btw_type` empty and the rules decide. A listed `document` must be in
the company folder; until it is, the cost is an open point. Two identical rows (same day,
counterparty, description and amount, no document) count as one receipt imported twice. Add an
`id` column to keep them apart.

Every rule in the engine links to its official source in [docs/sources.md](docs/sources.md).

## BTW types

| Type | Cost | Sale |
|---|---|---|
| `binnenland` | Dutch BTW deducted in 5b | 1a / 1b / 1c by rate |
| `verlegd` | domestic reverse charge: 2a and 5b | 1e, the customer pays the BTW |
| `icl_verwerving` | from the EU: 4b and 5b | to an EU business: 3b |
| `import` | from outside the EU: 4a and 5b | — |
| `export` | — | 1e |
| `vrijgesteld` | exempt, no effect | 1e |
| `buitenlandse_btw` | foreign VAT on a receipt abroad: never deductible | — |
| `niet_aftrekbaar` | Dutch BTW that may not be deducted: an invoice not in the company's name, restaurant food and drink | — |
| `geen` | outside BTW: salary, tax, own transfers | — |

## Rules

```csv
match,direction,btw_type,vat_rate,bank,category,status,note
Cloudco,expense,import,,match,,approved,US hosting
SumUp,income,,,aggregate,omzet,approved,card payouts; covered by the monthly revenue booking
Belastingdienst,any,geen,,ignore,,approved,tax payments need no invoice
```

`match` is text in the counterparty name, or a `/regex/`. `bank` says what a bank line needs:
its own document (`match`), nothing because a periodic booking covers it (`aggregate`), or
nothing at all (`ignore`). Only `approved` rules make a return final. A booking classified by a
`proposed` rule counts in the figures but keeps the return a draft.

## Design rules

- **Cents are integers.** No float ever touches an amount. 21% is rounded half up on the exact
  value.
- **Imports are idempotent.** Every record has a stable id. The CSV and the PDF of the same ING
  statement give the same ids, so importing both never double books.
- **A PDF must add up.** An ING PDF is refused when its lines do not add up to the totals printed
  on it. A misread page never enters the ledger.
- **A person approves.** Nothing the tool or a model proposes makes a return final.
- **One folder per company.** Nothing is shared between two companies.

## Not supported yet

KOR (rubriek 5d) and private use (1d), margin schemes, OSS returns, corrections (suppletie),
foreign-currency bookings (convert to EUR first), and filing
through Digipoort. Banks other than ING and Qonto: write an importer in `src/import/` that
returns bank lines.

## Tests

```sh
npm test
```

All test data is invented.

## Credits

The BTW types and the rubriek mapping follow the Dutch layer of a TaxHacker fork
([vas3k/TaxHacker](https://github.com/vas3k/TaxHacker), MIT). No TaxHacker code is included;
`src/import/taxhacker.js` reads its database format.

## Licence

MIT. See [LICENSE](LICENSE).
