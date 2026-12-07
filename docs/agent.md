# The agent

`fm agent run` is a bookkeeper that runs every morning over a books folder. It keeps one folder
per company, and writes to you only when something needs you.

It never moves money, sends an invoice, files a return, or approves its own work.

## Start

```sh
node bin/fm.js agent init ~/books
node bin/fm.js init ~/books/entities/acme --name "Acme B.V." --btw NL000000000B01 --start 2026-01-01
cp ~/Downloads/statement.csv ~/books/entities/acme/inbox/
node bin/fm.js agent run ~/books
node bin/fm.js agent schedule ~/books            # prints the daily task; --install registers it (Windows)
```

To try it without your own data, run the demo company in [examples/demo-books](../examples/demo-books/README.md).

## What one run does

| Step | What | Who |
|---|---|---|
| 1 | Fetch new bank transactions (Qonto), when a key is stored, and their attachments into `documents/` | code |
| 2 | Move each document in `intake/` to the company it belongs to | code; the model only when code cannot tell |
| 3 | Per company: import the inbox, classify, match, write the BTW reports and the [module](modules.md) reports | code |
| 4 | Read new invoices and receipts into `inbox/review/`; the gate checks each one a second time, and code checks each one against the books | model, gate, code |
| 5 | Propose a rule for each counterparty no rule knows | model |
| 6 | Per company again with the new rules, then the watch list and the modules' messages | code |
| 7 | Write `dashboard.html` for all companies | code |
| 8 | One line in `runlog.md`; `outbox/<date>.md` and a notification when there is something to say; a git commit when `commit` is on | code |

A repeated run changes nothing: imports are keyed on ids. One run at a time per books folder.
A step that fails is reported in the outbox; the other steps still run. So is a plugin that
does not load, a notification that fails, and a commit that fails.

## Documents that cannot be read

The reader keeps `inbox/read-failures.json` in each company folder. It maps each document path
to `{ "count": n, "last": "YYYY-MM-DD", "error": "..." }`; the error is limited to 200 characters.
Failures on the same run date count once. The first two dates report the read error. On the
third date the document is parked, without another model call, and later runs leave it parked.

A parked document produces a message, not an error:
`<company>: <document> could not be read (<error>) and is no longer retried. Read it yourself and add it, or delete the file`.
It stays in `documents/`. To retry it after fixing the cause, remove its entry from
`inbox/read-failures.json`. A successful read removes its failure entry.
The importer leaves both `placed.jsonl` and `read-failures.json` in the inbox; they are agent
state, not bank files.

## How you approve

The easiest way is the review screen: `fm agent review <books> --open`. It shows each document
next to the values the model read, with Approve and Reject, and each proposed rule with Approve.
It runs on your computer only (127.0.0.1, with a random token in the link).

| What | On the review screen | By hand |
|---|---|---|
| A rule the model proposed | Approve rule | Check it in `rules.csv`, then `fm approve <company> "<match>"` |
| A booking the model read | Correct the fields, then Approve (or Reject) | Check the row in `inbox/review/`, fix it, move the file to `inbox/` |
| A return you filed | | `fm filed <company> 2026-Q3 --date 2026-10-28`; the deadline reminder stops |
| A message you checked and that needs nothing (two real invoices that look like a double payment) | | `fm dismiss <company> <key>`; the key is in the run output and in `reports/<module>.md` |
| A document left in `intake/` | | Move it to `entities/<company>/documents/` yourself |

Only approved rules count in a return. A booking the model read never reaches the ledger until
you approve it. A rejected row is kept in `inbox/review/rejected/` and its document is not read
again.

## Settings: `finance.config.json`

Every key is optional. Missing keys take the default.

| Key | Default | What |
|---|---|---|
| `entities` | `"entities"` | folder with one sub-folder per company |
| `models.provider` | `"claude-cli"` | `"claude-cli"`: Claude Code CLI; `"codex-cli"`: Codex CLI with your ChatGPT plan, no API key; `"openai"`: any OpenAI-compatible chat-completions API; `"none"`: switch model judgment off |
| `models.model` | unset | shared model for `"openai"` (required unless each used tier has an override) and `"codex-cli"` (unset uses your Codex default) |
| `models.base_url` | `"https://api.openai.com/v1"` | API root for `"openai"`; the agent appends `/chat/completions` |
| `models.secret` | `"openai:api-key"` | stored API key for `"openai"`; use `OPENAI_API_KEY_SECRET` in the environment or Windows Credential Manager |
| `models.reader` / `vision` / `rules` | provider-dependent | overrides for text documents, scans and photos, and rule proposals; Claude defaults to `"sonnet"` / `"haiku"` / `"sonnet"`; Codex and OpenAI fall back to `models.model` |
| `steps.fetch` / `intake` / `read` / `propose` / `dashboard` | all `true` | switch a step off |
| `intake` | `"intake"` | the one folder for documents of every company |
| `gate.provider` | `"none"` | `"jev"`: a second judge on every read (see The gate) |
| `gate.secret` / `gate.model` | `"openrouter:api-key"` / `"typesafe/jev-1.13"` | the stored OpenRouter key and the Jev model |
| `sources.qonto.secret` | `"filing-machine:qonto"` | name of the stored Qonto key (see Secrets) |
| `sources.qonto.days_back` | `40` | the furthest back a normal fetch looks |
| `notify` | `["file"]` | add `"desktop"` for a notification on Windows, macOS or Linux |
| `commit` | `false` | commit the books folder after each run (it must be a git repository) |
| `schedule` | `"08:45"` | time of the daily run, for `fm agent schedule` |
| `plugins` | `[]` | your own steps, see below |
| `info_day` | `1` | weekday (0 = Sunday) on which housekeeping messages go out; deadlines go out every day |

## Secrets

Secrets never live in the books folder.

- **Environment:** `FILING_MACHINE_QONTO_USER` and `FILING_MACHINE_QONTO_SECRET`. The prefix is the
  secret name in capitals, with every other character as `_`.
- **Windows Credential Manager:** `cmdkey /generic:filing-machine:qonto /user:<login> /pass:<secret-key>`.
- macOS Keychain and Linux secret-service are not supported yet. Use the environment.

When fetching is on and a company has a Qonto account but its key is missing, the run says:
`Qonto key "<secret name>" is not stored on this computer, so no bank lines were fetched. Store it as environment variables <PREFIX>_USER and <PREFIX>_SECRET`.
It says this once per run, even with several accounts or companies.

Attachments on Qonto transactions (PDF, JPEG, PNG, text) are downloaded into `documents/` as
`qonto-<date>-<id>-<name>`. Each Qonto id is downloaded once and remembered in
`state/qonto-attachments-seen.json`. A file whose content is already in `documents/` (from Gmail, or
put there by hand) is not saved again. A download that fails is a run error and is tried again on
the next run.

With Jev configured and its key missing, the run says:
`Gate key "<secret name>" is not stored on this computer, so documents are read once without a second check`.
The reader runs with no gate. Neither missing key is an error.

## Plugins

A plugin is your own step, without changing this code: a JavaScript module in the books folder,
listed under `plugins`. Its default export is an object with any of these:

| Hook | When | Use it for |
|---|---|---|
| `beforeRun(ctx)` | before the import | fetch a payout report or a statement into an inbox |
| `afterRun(ctx, result)` | after the run | add your own checks to `result.messages` |
| `notify(text, result)` | when there is something to say | another channel: chat, mail, phone |
| `model` | intake, reading, proposals | another model: `{ ask(prompt, { model, file }) }` returns text; `file` is a scan to send along |
| `gate` | reading | another second judge: `{ check(text, read, company) }`, see `src/agent/gate.js` |
| `modules` | every company, every run | your own finance functions, see [modules.md](modules.md) |

`ctx` is `{ books, config, entities, today, readSecret }`. A failing hook is reported in the
outbox and never stops the run. A `notify` plugin sends on your behalf: you own what it sends.
See [examples/demo-books/plugins/hello.mjs](../examples/demo-books/plugins/hello.mjs).

## The intake folder

Drop any document in `<books>/intake/`. Code reads it and looks for each company's BTW id, KvK
number and IBANs (a strong sign) and its name without the legal form (a weak sign). One company
found: the document moves to that company's `documents/`. Nothing found: the model chooses
between your companies, or says it cannot tell; its review row then asks you to confirm the
company. Two companies found, for example an invoice
between them: it stays in `intake/` and the outbox asks you to place it, because it may belong
in both books. On 158 real receipts of one company, code placed 128 and none in the wrong
company; the other 30 went to the model.

## The gate

The gate is a second judge on every document the model reads. The built-in gate is
[Jev](https://typesafe.ai) through OpenRouter: a classifier that only answers yes/no statements
and picks between options. Per document it checks the date, total and BTW amount the reader
found, and judges five statements that code turns into a BTW type. All of it in one call, about
0.0001 USD.

The gate never approves. A row in `inbox/review/` says "checked twice" or names the doubt
("CHECK: Jev reads BTW type import"), so you look there first. A scan has no text to check
against, so the vision model first copies its text in a call of its own; the gate then checks
the reading against that copy.

Measured on 79 real receipts that were never used for tuning (68 with text, 11 scans), for
0.005 USD: the gate agreed on 66, and 62 of those matched the filed books. The 4 others are
doubts about the filing, where the document or an approved rule says otherwise; code now flags
one of them (a date before the books start). It flagged 13 for a person: 6 with a real error,
7 correct.

## Checks against the books

A reading can be right and still be wrong for the books. Code checks every row the model reads
against the ledger and the bank before a person sees it, and writes each doubt as "CHECK:":

| Check | Why |
|---|---|
| The same party and total within 3 days, or the same invoice number, is booked already | approving it would count its BTW twice |
| The bank paid this amount near the date with day and month swapped, and not near the date as read | "6/7/26" read the wrong way round |
| The date is before the books start or after today | a typo on the document, or a misreading |
| The counterparty is the company itself | the buyer's name was read as the supplier's |
| The model chose the company in intake | no name or number of the company was found on it |

On 160 real bookings with bank data, the date check raised no false doubt. It catches a swap
only where the payment follows the receipt within days, as with a card payment at the till.

## What the model may do

The model reads a document and proposes. Code checks every answer before a person sees it: a
made-up BTW type or a rule that does not match the name is dropped, a foreign currency or a low
confidence is flagged, and every rule lands as `proposed`. Text inside a document is treated as
data. With `claude-cli` the model has no tools at all: a scan or photo is sent inside the
message, so the model cannot open any other file.

Choose one provider in `finance.config.json`. The existing Claude setup keeps its model defaults:

```json
{"models": {"provider": "claude-cli", "reader": "sonnet", "vision": "haiku", "rules": "sonnet"}}
```

For Codex, install the Codex CLI and sign in with your ChatGPT plan (`codex login`). Tested with
Codex CLI 0.163. Leave the model unset to use Codex's built-in default, or set `models.model` and
per-tier overrides:

```json
{"models": {"provider": "codex-cli"}}
```

Codex runs with no tools, in a fresh empty temporary folder that is removed after the call:
`--ignore-user-config` keeps your own Codex plugins, MCP servers and hooks out of the run (your
login still works), `-c features.shell_tool=false` takes the shell away, and the sandbox is
read-only. Both switches matter: with either one missing, Codex listed the home folder when a
prompt asked it to. Your own Codex settings, such as a default model, do not apply here; set
`models.model` instead. Every answer is validated by code; a person approves every proposed
rule and booking.

For an OpenAI-compatible API, set `OPENAI_API_KEY_SECRET` outside the books folder. A custom
secret name uses the same naming rule as Secrets above. The key is passed to a child Node
process through its environment, never as a command argument or file. Use the endpoint's model
names; these example names are placeholders:

```json
{"models": {"provider": "openai", "model": "example-text-model", "vision": "example-vision-model", "base_url": "https://api.example.invalid/v1", "secret": "openai:api-key"}}
```

OpenAI requests contain only the prompt and any attached image, with no tools offered. Both
Codex and OpenAI accept JPEG and PNG attachments. For a PDF scan without text, save it as JPEG
or PNG, or use `"claude-cli"`. PDFs with extracted text use the normal text prompt.

To switch model judgment off:

```json
{"models": {"provider": "none"}}
```
