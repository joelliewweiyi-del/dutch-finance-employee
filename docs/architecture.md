# Architecture

dutch-finance-employee is a finance employee for small companies, built so that anyone can run it on
their own books and extend it without changing its core.

## The flow

```
sources            ledger (plain files)        modules                 outputs
-------            --------------------        -------                 -------
bank: ING, Qonto   ledger/bank.jsonl           btw (the return)        reports/*.md
intake/ folder ──► ledger/bookings.jsonl  ──►  subscriptions      ──►  dashboard.html
inbox/ per company rules.csv                   payables                outbox/<date>.md
plugins            documents/                  receivables             notification
                                               pnl, cash, plugins      runlog.md
           judgment: the model reads ─► the gate checks ─► a person approves
```

## Principles

1. **The books are plain files.** One folder per company: JSON Lines for the ledger, a CSV of
   rules, the documents themselves. Put the folder in git and every change has a date and a diff.
   No database, no account, no lock-in.
2. **Code decides what code can decide.** Amounts are whole cents. Matching, the BTW return,
   subscriptions and double payments are code with tests. A model is used only for judgment:
   reading a document, proposing a rule, placing a document no identifier places.
3. **Every judgment is checked.** Code validates every model answer. A gate (Jev) checks what the
   model read. A person approves every rule and every booking the model read. The machine never
   approves its own work, moves money, sends a message to a third party, or files a return.
4. **Silence is the normal result.** The agent writes to its person only when something needs
   them. A finding they checked can be dismissed for good.
5. **Say what is not known.** Bank data that stops early, a balance the bank does not report, a
   sale from before the first bank line: shown as unknown, never guessed.
6. **The core stays small.** New banks, new finance functions, new models and new channels are
   extensions, not changes to the core.

## Extension points

| To add | Write | Where |
|---|---|---|
| A bank or file format | an importer that returns bank lines or bookings | `src/import/` |
| A finance function | a module: `{ name, title, run(e, today, ctx) }` | a plugin, or `src/modules/` |
| A source (mailbox, payout report) | a plugin with `beforeRun(ctx)` that drops files in an inbox or `intake/` | your books folder |
| A model | a plugin with `model: { ask(prompt, { model, file }) }` | your books folder |
| A second judge | a plugin with `gate: { check(text, read, company) }` | your books folder |
| A message channel | a plugin with `notify(text, result)` | your books folder |

See [agent.md](agent.md) for the plugin hooks and [modules.md](modules.md) for modules.

## Where things live

| Path | What |
|---|---|
| `src/btw.js`, `src/form.js`, `src/report.js` | the Dutch BTW return: rubrieken, rounding, the report |
| `src/import/` | importers: ING CSV and PDF, Qonto, bookings CSV, TaxHacker |
| `src/match.js`, `src/rules.js` | matching bank lines to bookings; the rules file |
| `src/watch.js` | deadlines, missing receipts, unpaid invoices, low balance |
| `src/modules/` | the finance functions beyond the return |
| `src/dashboard.js` | one HTML page for all companies |
| `src/agent/` | the daily run: config, intake, reader, gate, proposals, fetch, secrets, notify, schedule, plugins; and the review screen |
| `examples/demo-books/` | an invented company to try everything |
| `test/` | all tests, all on invented data |

## Scope today, and what comes next

Today it knows the Dutch BTW return, ING and Qonto. For the model it can use the Claude Code CLI,
the Codex CLI, or any API that speaks the OpenAI chat format (see [agent.md](agent.md)). These
are the next extensions, roughly in order of value:

1. **A mail source:** receipts straight from a mailbox into `intake/`.
2. **More banks:** a CSV importer per bank (Rabobank, ABN AMRO, bunq, Revolut).
3. **Year end:** the pack for the accountant from the P&L, the balance items and the documents.
4. **Other countries:** the return is the one Dutch part. Another country is a new return
   module with its own boxes; the ledger, matching and modules stay the same.
