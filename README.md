# dutch-finance-employee

Quarterly BTW (VAT) return prep for a small Dutch BV. It books, matches and computes. A person
files and pays.

You give it your bank export and your invoices. It gives you the figures for the quarterly
*aangifte omzetbelasting*, box by box, with every figure traced to a document. It never files,
pays or sends anything.

It is a command-line tool in Node, with no dependencies and no database. A company's books are a
folder of plain files. Put the folder in git and every change has a date and a diff, for the
seven years you must keep your records.

> **Status: early.** It reproduces a real, filed quarter to the cent and its tests pass, but only
> one company has used it so far. Check every return yourself before you file. This is not tax
> advice.

## Try it in five minutes

An invented design studio with one quarter of bank lines and invoices is in
[examples/quickstart](examples/quickstart/README.md). With Node 20 or later:

```sh
git clone https://github.com/joelliewweiyi-del/dutch-finance-employee
cd dutch-finance-employee
cp -r examples/quickstart/studio /tmp/studio
node bin/fm.js run /tmp/studio --today 2026-10-15
node bin/fm.js report /tmp/studio --quarter 2026-Q3
```

The report is a draft with one open point, a rule you still have to approve. The quickstart walks
you through it, and then lets your own model read the invoices.

## Bring your own model

Code does the arithmetic. A model is used only for judgment, e.g., reading an invoice. You choose
the model with one setting, `models.provider`, in `finance.config.json`:

| You have | Setting | What it uses |
|---|---|---|
| a Claude plan | `"claude-cli"` (the default) | [Claude Code](https://docs.claude.com/en/docs/claude-code), signed in. No API key. |
| a ChatGPT plan | `"codex-cli"` | the [Codex CLI](https://github.com/openai/codex), signed in. No API key. |
| an API key | `"openai"`, with `model` and `base_url` | any API that speaks the OpenAI chat format. The key comes from the environment. |
| no model | `"none"` | you type the invoices into a CSV yourself |

The model gets no tools in any of these. It cannot open files or run commands. It only answers in
text, and code checks every answer before a person sees it. Details, and the settings for each
provider, are in [docs/agent.md](docs/agent.md).

## How it works

There are four parts to know before you trust a return.

### 1. The Belastingdienst rules, box by box

Every booking has a BTW type. The type and the direction (sale or cost) decide its box. The code
is one function, `computeReturn` in [src/btw.js](src/btw.js). Each rule links to its official
source in [docs/sources.md](docs/sources.md).

| Box | What goes there | Test |
|---|---|---|
| 1a | sales at 21%, and their BTW | [test/btw.test.js](test/btw.test.js) "a 21% sale lands in 1a" |
| 1b | sales at 9% | [test/btw.test.js](test/btw.test.js) "a 9% sale lands in 1b, not 1a" |
| 1c | sales at any other rate above 0% | [test/regressions-rates-coverage-ids.test.js](test/regressions-rates-coverage-ids.test.js) "a 15% sale goes to 1c" |
| 1e | sales where your customer pays the BTW (domestic reverse charge) | [test/btw.test.js](test/btw.test.js) "domestic reverse charge" |
| 2a | costs where the BTW is reverse-charged to you; you deduct it again in 5b | [test/btw.test.js](test/btw.test.js) "domestic reverse charge" |
| 3b | sales to a business in another EU country | [test/btw.test.js](test/btw.test.js) "a sale to an EU business goes to 3b" |
| 4a | services from outside the EU; you pay the BTW and deduct it in 5b | [test/btw.test.js](test/btw.test.js) "a reverse-charged service from outside the EU" |
| 4b | goods and services from another EU country; the same | [test/btw.test.js](test/btw.test.js) "an EU service lands in 4b, not 4a" |
| 5b | Dutch BTW on your costs, plus 2a, 4a and 4b | [test/btw.test.js](test/btw.test.js) "Dutch BTW on a cost is deducted in 5b" |
| 5a, 5c | BTW owed, and what you pay or get back | [test/btw.test.js](test/btw.test.js) "a 21% sale lands in 1a and its BTW is owed in 5a" |

Some rules apply to every box:

- **Whole euros, in your favour.** The form takes whole euros. The Belastingdienst lets you round
  in your favour. BTW you owe rounds down and BTW you deduct rounds up. Code:
  [src/form.js](src/form.js). Test: [test/form.test.js](test/form.test.js).
- **Cents are integers.** No floating-point number ever touches an amount. 21% is rounded half up
  on the exact value. Code: [src/money.js](src/money.js). Test:
  [test/money.test.js](test/money.test.js).
- **No deduction without an invoice.** A cost without a document keeps the return a draft. Test:
  [test/btw.test.js](test/btw.test.js) "a cost without a document keeps the return a draft".
- **Foreign VAT is never deducted**, and neither is Dutch BTW you may not deduct, e.g., on a
  restaurant bill. Test: [test/btw.test.js](test/btw.test.js) "foreign VAT on a receipt abroad".

### 2. How invoices are stored and read

Each company is one folder. The invoices and receipts are kept in `documents/` exactly as they
came in. The ledger in `ledger/bookings.jsonl` lists each one with its amounts, BTW type and file.

You can add invoices in two ways:

- **Type them** into a bookings CSV and drop it in `inbox/`. Code:
  [src/import/bookings-csv.js](src/import/bookings-csv.js).
- **Let a model read them.** Drop the files in `intake/`. Code then places each file with the right
  company, by its BTW number, KvK number or IBAN. The model is asked only when code cannot tell.
  Code: [src/agent/intake.js](src/agent/intake.js).

The reader is [src/agent/read.js](src/agent/read.js). It reads the text of a PDF first. Only a
scan or a photo goes to the model as an image. Code then checks each reading against the books,
e.g., a receipt that is booked already. Code: [src/agent/check.js](src/agent/check.js). Every
reading goes to `inbox/review/`, never straight into the ledger.

Bank lines come from an ING export (CSV or PDF), from Qonto, or from your own importer in
[src/import/](src/import/). Each bank line is matched to its invoice in
[src/match.js](src/match.js), so you see which payments still lack a document.

### 3. What happens when something does not fit

Nothing that is unclear is guessed. Each problem lands in one place a person reads.

| Problem | Where it lands |
|---|---|
| A booking with no BTW type, an unapproved rule, a rate the amounts contradict, a missing invoice, a foreign currency | an open point in the report, `reports/btw-<quarter>.md`. The report stays a **draft** until the list is empty. Code: [src/btw.js](src/btw.js) |
| Money that came in with no sales invoice booked | an open point: it may be a sale the return would miss. Test: [test/readiness.test.js](test/readiness.test.js) |
| An invoice the model read that you have not checked | an open point, and a row on the review screen |
| Bank data that stops before the quarter ends | the report says so and stays a draft. Code: [src/report.js](src/report.js) |
| A file it cannot import | it stays in `inbox/` |
| A document it cannot place with a company | it stays in `intake/` |
| A document the model fails to read three days in a row | it is parked, with one message to you |
| A card payment with no receipt | counted under the report's status line, in the daily run line, the watch list and the dashboard, and listed in the report. It does not block, because no BTW is deducted for it. Test: [test/readiness.test.js](test/readiness.test.js) |
| An invoice and its receipt for one payment, both read | the second one's review note names the first: approve one, reject the other. Test: [test/agent.test.js](test/agent.test.js) |
| A document dated in a quarter you already filed | the report says the quarter is filed and must not be filed again; the open points are a correction. Test: [test/regressions-rates-rules-report.test.js](test/regressions-rates-rules-report.test.js) |
| A configured step that did not run, e.g., no bank key | the run is `degraded (<step>)` in the runlog, never `ok`. Test: [test/agent.test.js](test/agent.test.js) |

The daily run collects all of this into one message for you in `outbox/<date>.md`, and stays
silent when nothing needs you. Code: [src/agent/run.js](src/agent/run.js),
[src/agent/notify.js](src/agent/notify.js).

### 4. Where a person approves

The machine never approves its own work.

| Step | Who decides | How |
|---|---|---|
| A rule for a counterparty, e.g., "this supplier is Dutch, 21%" | you | `fm approve <company> "<name>"`, or Approve on the review screen. A model only ever writes `proposed`. Code: [src/agent/propose.js](src/agent/propose.js) |
| An invoice the model read | you, next to the document | the review screen, `fm agent review <books>`. Code: [src/agent/review.js](src/agent/review.js) |
| The return is final | code, only when every booking is approved and nothing is open | `final` in [src/btw.js](src/btw.js) |
| Filing | you | type the figures into Mijn Belastingdienst Zakelijk, then record it with `fm filed` |
| Paying | you | there is no payment code. The bank connection only reads. |

## Commands

```sh
node bin/fm.js init books/acme --name "Acme B.V." --btw NL000000000B01 --start 2026-07-01 --lang en
node bin/fm.js run books/acme                          # import the inbox, classify, match, write reports
node bin/fm.js report books/acme --quarter 2026-Q3     # print a return
node bin/fm.js approve books/acme "Cloudco"            # you checked this rule
node bin/fm.js filed books/acme 2026-Q3 --date 2026-10-28
node bin/fm.js dashboard books/acme books/other --out books.html
```

Running `run` twice changes nothing. Reports are in Dutch unless the company has `"lang": "en"`,
or you pass `--lang en`. The box numbers are the same as on the form.

For several companies and a model, use the agent. `fm agent run <books>` runs everything above
every morning, reads new invoices and writes to you only when something needs you. See
[docs/agent.md](docs/agent.md) and [docs/architecture.md](docs/architecture.md).

## The company folder

| Path | What |
|---|---|
| `entity.json` | name, KvK, BTW number, start date, bank accounts, and the quarters you filed |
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
the company folder. Until it is, the cost is an open point.

## BTW types

| Type | Cost | Sale |
|---|---|---|
| `binnenland` | Dutch BTW deducted in 5b | 1a, 1b or 1c by rate |
| `verlegd` | domestic reverse charge: 2a and 5b | 1e, the customer pays the BTW |
| `icl_verwerving` | from the EU: 4b and 5b | to an EU business: 3b |
| `import` | from outside the EU: 4a and 5b | not used |
| `export` | not used | 1e |
| `vrijgesteld` | exempt, no effect | exempt, on no box |
| `buitenlandse_btw` | foreign VAT on a receipt abroad, never deductible | not used |
| `niet_aftrekbaar` | Dutch BTW that may not be deducted, e.g., restaurant food and drink | not used |
| `geen` | outside BTW, e.g., salary, tax payments, own transfers | outside BTW |

## Rules

```csv
match,direction,btw_type,vat_rate,bank,category,status,note
Cloudco,expense,import,,match,,approved,US hosting
SumUp,income,,,aggregate,omzet,approved,card payouts; covered by the monthly revenue booking
Belastingdienst,any,geen,,ignore,,approved,tax payments need no invoice
```

`match` is text in the counterparty name, or a `/regex/`. `bank` says what a bank line needs:

- `match` means each bank line needs its own document.
- `aggregate` means a periodic booking covers it.
- `ignore` means it needs no document.

Only `approved` rules make a return final.

## Beyond the return

Every run also writes a report per finance function. These cover duplicate bookings,
subscriptions, payables, receivables, expense claims, profit and loss, and cash. You can add your
own in a few lines. See [docs/modules.md](docs/modules.md).

`fm journal` builds the double-entry ledger from the same books: balance sheet, profit and loss,
trial balance, with checks against the return and the bank's own balance, and the AFAS Profit
import as files. See [docs/ledger.md](docs/ledger.md).

## Not supported yet

- The KOR (small business scheme), private use (1d) and margin schemes.
- OSS returns, the ICP listing (opgaaf ICP) and corrections of a filed return (suppletie).
- Bookings in a foreign currency. Convert to EUR first.
- Filing through Digipoort.
- Banks other than ING and Qonto. Write an importer in `src/import/` that returns bank lines.

## Tests

```sh
npm test
```

All test data is invented.

## Credits

The BTW types and the box mapping follow the Dutch layer of a TaxHacker fork
([vas3k/TaxHacker](https://github.com/vas3k/TaxHacker), MIT). No TaxHacker code is included.
`src/import/taxhacker.js` reads its database format.

## Licence

MIT. See [LICENSE](LICENSE).
