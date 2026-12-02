# Quickstart, one quarter in five minutes

Voorbeeld Studio B.V. is an invented Dutch design studio. Every name, IBAN and amount in this
folder is made up. Its third quarter of 2026 is here as a small business would have it:

| File | What |
|---|---|
| `studio/inbox/NL00INGB0000000001_2026-07-01_2026-09-30.csv` | the bank: an ING business export, 11 lines |
| `studio/inbox/invoices.csv` | 2 sales invoices and 6 bills, typed as a bookings CSV |
| `studio/documents/*.pdf` | the 8 invoices themselves |
| `studio/rules.csv` | how each counterparty is treated for BTW |
| `studio/entity.json` | the company: name, BTW number, bank account, `"lang": "en"` |

You need Node 20 or later and a clone of this repository. Nothing else for part 1.

## Part 1. Bank and invoices in, a BTW return out (2 minutes)

Work on a copy, because a run moves the files it reads out of `inbox/`.

```sh
cp -r examples/quickstart/studio /tmp/studio
node bin/fm.js run /tmp/studio --today 2026-10-15
```

`--today` makes the run behave as if it were 15 October 2026: the quarter is over, and the return
is due on 31 October. `run` imports the bank file and the invoices, gives each invoice its BTW
type from `rules.csv`, matches every bank line to its invoice, and writes the return to
`reports/btw-2026-Q3.md`. It prints what it did as JSON.

```sh
node bin/fm.js report /tmp/studio --quarter 2026-Q3 --today 2026-10-15
```

The report starts with:

```
**DRAFT.** 1 open point left. Do not file until that list is empty.
```

and further down:

```
## Open points

- 2026-09-08 Drukkerij Voorbeeld 5521: BTW type binnenland is proposed, not approved
```

The printer is a new supplier. Its rule in `rules.csv` treats it as Dutch BTW at 21%, to be
deducted, and its status is `proposed`. A proposed rule counts in the figures, but only a person
makes it final. Open
`studio/documents/drukkerij-5521.pdf`, see the 21% BTW on it, and approve:

```sh
node bin/fm.js approve /tmp/studio "Drukkerij"
node bin/fm.js report /tmp/studio --quarter 2026-Q3 --today 2026-10-15
```

Now the report says **Ready to file** and shows what to type into the form:

| Box | Turnover | BTW | Where it comes from |
| --- | ---: | ---: | --- |
| 1a | 4.000 | 840 | the Dutch client, 21% |
| 3b | 2.500 |  | the German client, an EU business, so no Dutch BTW |
| 4a | 60 | 12 | US hosting. You pay the BTW yourself and deduct it in 5b. |
| 4b | 150 | 31 | the Irish font licence, the same way |
| 5a |  | 883 | BTW owed |
| 5b |  | 307 | BTW you deduct: the Dutch bills, plus 4a and 4b |
| 5c |  | **576** | **to pay** |

Below the form, every box lists its invoices to the cent, each with its document. The figures
are whole euros, rounded in your favour as the Belastingdienst allows. BTW you owe rounds down and
BTW you deduct rounds up.

Two more things in the report:

- **Lunchcafe De Voorbeeld, -18,50**, under "Without a document", and counted under the status line.
  A card payment with no receipt. It does not block the return, because without a receipt no BTW is deducted for it. Drop the
  receipt in `documents/` and book it if you want the deduction.
- **Belastingdienst** and **bank charges** need no invoice, because their rules say `ignore`.

The tool stops here. A person types the figures into Mijn Belastingdienst Zakelijk, files, and
pays. Then record it, so the reminders stop:

```sh
node bin/fm.js filed /tmp/studio 2026-Q3 --date 2026-10-20
```

## Part 2. Let your model read the invoices (3 minutes)

In part 1 the invoices were typed into `invoices.csv`. Here a model reads the PDFs instead, and
you check each reading next to its document. For text PDFs install the reader once:
`npm i -g @firecrawl/pdf-inspector`.

```sh
node bin/fm.js agent init /tmp/books
cp -r examples/quickstart/studio /tmp/books/entities/studio
rm /tmp/books/entities/studio/inbox/invoices.csv
```

Choose your model in `/tmp/books/finance.config.json`. One setting, `models.provider`:

| You have | Setting | Needs |
|---|---|---|
| a Claude plan | `{"provider": "claude-cli"}` (the default) | [Claude Code](https://docs.claude.com/en/docs/claude-code), signed in |
| a ChatGPT plan | `{"provider": "codex-cli"}` | the [Codex CLI](https://github.com/openai/codex), signed in with `codex login` |
| an API key | `{"provider": "openai", "model": "<model name>", "base_url": "<https://…/v1>"}` | any OpenAI-compatible API; the key in the environment as `OPENAI_API_KEY_SECRET` |

For example, with a ChatGPT plan:

```json
{
  "entities": "entities",
  "models": { "provider": "codex-cli" },
  "notify": ["file"],
  "commit": false,
  "plugins": []
}
```

Then run the agent once, and open the review screen:

```sh
node bin/fm.js agent run /tmp/books --today 2026-10-15
node bin/fm.js agent review /tmp/books --open
```

The run read the 8 PDFs into `entities/studio/inbox/review/`, nothing into the books yet. The
return is a draft with 10 open points: 8 readings wait for you, and 2 payments came in for which
no sales invoice is booked yet. The review screen shows each reading next to its PDF. Correct a
field if the model misread it, then Approve. Approve the printer's proposed rule there too. Stop
the screen with Ctrl+C and run again:

```sh
node bin/fm.js agent run /tmp/books --today 2026-10-15
node bin/fm.js report /tmp/books/entities/studio --quarter 2026-Q3 --today 2026-10-15
```

Same return as in part 1, now read by your model and checked by you. The run also wrote
`/tmp/books/dashboard.html` (one page for all your companies) and `/tmp/books/outbox/`, the
messages for you.

## Now your own company

```sh
node bin/fm.js agent init ~/books
node bin/fm.js init ~/books/entities/mine --name "Your Company B.V." --btw NL…B01 --start 2026-07-01 --lang en
```

1. Put your bank export in `~/books/entities/mine/inbox/`. ING CSV and PDF work, and Qonto. For
   another bank, see [src/import/](../../src/import/).
2. Put your invoices and receipts in `~/books/intake/`. The run moves each one to the right
   company and reads it.
3. `node bin/fm.js agent run ~/books`, then `node bin/fm.js agent review ~/books --open`.
4. Each new counterparty gets a proposed rule. Check it, approve it on the review screen.
5. Run again until the report says ready, then file it yourself.

Keep `~/books` in git. Then every change has a date and a diff, for the seven years you must keep
the records.
