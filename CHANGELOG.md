# Changelog

All notable changes. Dates are when the version was cut.

## Unreleased

- The daily Qonto fetch downloads each transaction's attachments (receipts, invoices) into
  `documents/`, where the read step finds them: PDF, JPEG, PNG and text; other types are skipped.
  An attachment is downloaded once, by its Qonto id (remembered in `state/qonto-attachments-seen.json`)
  and by content (SHA-256: a receipt Gmail brought already is not saved twice). Qonto's key never goes
  to the download link. A failed download is a run error and is tried again the next day; the bank
  lines are saved either way.
- `fm afas post`: posts the ledger to AFAS entry by entry, dry run by default, with a log of what AFAS
  accepted; a changed entry goes as a reversal plus the new version; a lost answer is settled from
  AFAS, never posted twice; a month with an untyped entry waits. `fm afas check` compares AFAS with
  the ledger per account; `fm afas map` proposes the account mapping from AFAS's chart export. See
  docs/ledger.md.
- `ledger.afas.creditor`: purchases post to one pilot creditor (`VaAs` 3) under our own invoice
  number, and their bank payments clear the open item. `ledger.afas.attachments`: `fm afas post --send`
  checks every invoice PDF first, then uploads each once as a dossier item (`KnSubject`) on its
  invoice, with a log that survives a lost answer; `--no-attachments` posts without. `fm afas check`
  reports missing documents. See docs/ledger.md.
- `fm journal --afas` is removed: `fm afas post` is the one path to AFAS, and it keeps the log.
- The ledger page checks two second sources: Qonto's own account balance (fetched by the daily run)
  and the filed return (`fm filed … --5a --5b --5c`), naming the bookings changed since filing.
- An opening balance in entity.json `ledger.opening`; the page names it while it is missing.

- `fm journal`: the double-entry ledger (inkoop, verkoop, bank, memoriaal) with balance sheet,
  profit and loss and trial balance, checked against the return per quarter and the bank's own
  balance chain; `--afas` writes AFAS FiEntries payloads as files, checked against AFAS's schema, and
  refuses while VAT codes are missing. Fixed assets (`inventaris`, from 450 euro) are written off
  monthly over 36 months. See docs/ledger.md.
- A bank payout that names an expense claim and pays its total is covered by the claim's bookings
  (`aggregate`). It counted as a payment without a document.
- Review rows carry `paid_by` and `claim`; Approve keeps them, so a cost paid privately stays on
  its claim and is never matched to a card charge.
- A booking paid privately (`paid_by`, or on an expense claim) is never matched to a card line. A
  subscription's next charge of the same amount took it, so that charge's own missing receipt was
  not counted.
- An invoice and its receipt for one payment are flagged on the review screen: the second one read
  says which document it repeats, also across runs. Approving both counted the cost twice.
- A review file with one row that has no date no longer hides its other documents from the
  "already queued" check, which made the next run read them all again.
- The report of a filed quarter says "filed on <date>, do not file it again" and calls later
  documents a correction. It said "draft, file once the list is empty".
- A run where a configured step did not run (no Qonto key, no gate key, or a plugin's own source
  via `result.skipped`) is `degraded (<step>)` in the runlog and the commit, never `ok`.
- Payments without a document are counted where a quarter's state is shown: under the report's
  status line (with their total), in the daily run line, the watch list and the dashboard. They still
  do not block the return. A draft no longer reads "2 open points" while 46 receipts are missing.
- Bring your own model: `models.provider` is `"claude-cli"`, `"codex-cli"` (a ChatGPT plan through
  the Codex CLI, no API key) or `"openai"` (any API in the OpenAI chat format). Codex runs with no
  tools and without the user's own Codex plugins or MCP servers.
- Reports in English: `"lang": "en"` in entity.json, `fm init --lang en` or `fm report --lang en`.
  The figures are the same; Dutch stays the default.
- A return stays a draft while money came in with no sales invoice booked, and while a document
  the model read waits for review. Before, such a quarter could show "ready to file".
- Exempt sales (`vrijgesteld`) are on no box, as the 2026 Belastingdienst guide says. They were in 1e.
- A sale at 21% or 9% whose BTW is not that rate of its turnover (more than 1 cent per 100 euros
  off) is an open point. So is a cost whose amounts imply the other Dutch rate. Both were missed
  when the implied rate was within half a point.
- A review row with an impossible date (2026-00-15) keeps every quarter a draft.
- `examples/quickstart`: an invented company with one quarter, from bank CSV and invoices to the
  return, in five minutes. A test runs it.
- Inbox imports leave the agent's `placed.jsonl` and `read-failures.json` state files in place.
- Failed reads count once per date and park on the third date, with a message instead of an error.
- Missing Qonto and Jev keys are reported; a missing Jev key disables the second check.
- Claims list costs not found in the bank, with an exact total and a possible private-payment message.
- Added regression tests for state files, parked reads, missing keys and claims candidates.
- Documented parked reads, missing-key messages and the claims report's new section.

## 0.2.0, unreleased

The engine gets a daily agent on top, and finance functions beyond the BTW return.

### Added

- `fm agent init | run | review | schedule`: one daily run over a folder of companies. See
  [docs/agent.md](docs/agent.md).
- Intake: one folder for all companies. Code places a document by BTW id, KvK, IBAN or name; the
  model chooses only when code finds nothing, and a person confirms its choice.
- Reading with a model (`claude-cli` built in, others as a plugin). Scans travel inside the
  message; the model has no tools.
- The gate: a second judge on every reading (Jev through OpenRouter). Scans are checked against a
  copy of their text made in a separate call.
- Checks against the books on every reading: already booked, a date read the wrong way round, a
  date outside the books, the company itself as the counterparty, a company the model chose.
- Review screen (`fm agent review`): each document next to what was read, with Approve and
  Reject. Local only, token-protected.
- Rule proposals for unknown counterparties, always `proposed` until a person approves.
- Qonto fetch, desktop notification, an outbox file, an optional git commit, a schedule.
- Plugins: modules, a gate, a model, a notifier, and steps before and after a run.
- Modules: `duplicates`, `subscriptions`, `payables`, `receivables`, `claims`, `pnl`, `cash`. See
  [docs/modules.md](docs/modules.md).
- `fm dismiss`: silence a message a person checked.
- Bookings CSV: optional `paid_by` and `claim` columns.

### Fixed

- ING PDF: the closing balance lands on the last line of the statement.
- A bank balance older than 14 days is shown with its date and never projected.
- The review screen shows a PDF at the width of its frame, without the page list.
- A test run leaves no temporary folders behind (`npm test`).

## 0.1.0, 6 October 2026

The engine: the Dutch BTW return in integer cents from bank lines and bookings. Imports for ING
(CSV and PDF), Qonto, a bookings CSV and TaxHacker; rules; the matcher; the watch list; the
report and the dashboard.
