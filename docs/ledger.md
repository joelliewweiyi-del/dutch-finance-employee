# The ledger and the AFAS export

`fm journal <company> [--from YYYY-MM-DD] [--to YYYY-MM-DD]` turns the books into a
double-entry ledger and writes `reports/grootboek-<to>.md`: the checks, what is not right yet, the
balance sheet, the profit and loss and the trial balance. Posting to AFAS is `fm afas post`, the one
path that keeps a log (below).

The ledger is a draft for the accountant. The chart, the depreciation term and the opening balance
are theirs to set. The opening balance goes in entity.json; the page names it while it is missing:

```json
"ledger": { "opening": { "date": "2026-09-09", "lines": [ { "account": "1100", "amount": 1 }, { "account": "0500", "amount": -1 } ] } }
```

## How each item is booked

| Item | Journal | Debit | Credit |
|---|---|---|---|
| A Dutch purchase (binnenland) | inkoop | cost account (without BTW), 1520 Voorbelasting | 1600 Crediteuren, or 1700 Te betalen declaraties when paid privately (`paid_by` or a claim) |
| A reverse-charge purchase (verlegd, icl_verwerving, import) | inkoop | cost account (the total), 1520 Voorbelasting (the self-assessed BTW, as in the return) | 1510 Btw verlegd af te dragen, 1600 or 1700 |
| Non-deductible BTW, foreign VAT, exempt, or no BTW type yet | inkoop | cost account, total | 1600 or 1700 |
| A purchase on category `inventaris`, from 450 euro excluding BTW | inkoop | 0210 Inventaris | as above; then 36 monthly memoriaal entries: 4800 Afschrijvingen / 0219 |
| The end of each quarter | memoriaal | 1500 and 1510 | 1520; the balance to 1550 Btw-afdracht |
| A sale | verkoop | 1300 Debiteuren | 8000 Omzet, 1500 Btw af te dragen |
| A bank line matched to a booking | bank | 1600 (or bank, for money in) | bank (or 1300); a difference goes to 4900 Koersverschillen |
| A claim payout | bank | 1700 | bank |
| A payment to the Belastingdienst | bank | 1550 Btw-afdracht | bank; a payment that fits no quarter's BTW within a euro is named |
| A transfer between own accounts | bank | the receiving account | the paying account, posted once |
| The opening balance | memoriaal | as entered in entity.json `ledger.opening` | as entered; it must balance |
| A bank line with no document | bank | 1900 Vraagposten | bank, until the document is booked |

The cost account comes from the counterparty's category in `rules.csv` (`software` 4000, `compute`
and `hosting` 4010, `telecom` 4020, `marketing` 4300, `representatie` 4310, `advies` 4400,
`administratie` 4410, `bankkosten` 4500, `belastingen` 4600, `uitbesteed_werk` 4700, `inkopen` 7000, `btw` 1550).
A counterparty without one lands on 4999 Overige kosten and is named on the page. A company adds
accounts and categories in `entity.json`:

```json
"ledger": {
  "accounts": { "4050": { "name": "Cursussen", "kind": "cost" } },
  "categories": { "cursus": "4050" },
  "afas": { "unit": 3, "journals": { "inkoop": "10", "verkoop": "20", "bank": "50", "memoriaal": "90" },
            "accounts": { "1600": "1610" }, "vat": { "binnenland21": "5", "import": "7" } }
}
```

## The checks on the page

| Check | Against | Test |
|---|---|---|
| Every entry balances | its own lines; a run stops if one does not | [test/ledger.test.js](../test/ledger.test.js) |
| BTW per ended quarter | `computeReturn` 5a and 5b on the same bookings, to the cent. Consistency, not a second source | "the BTW accounts of each quarter equal the return's 5a and 5b" |
| The filed return | the 5a, 5b and 5c filed (whole euros, `fm filed … --5a N --5b N --5c N`, kept in `filed_figures`). A difference names the bookings added, removed or changed since filing, from the snapshot `fm filed` keeps in `returns/<quarter>-filed-bookings.json` | [test/ledger-sources.test.js](../test/ledger-sources.test.js) |
| The bank feed is complete | the bank's own balances, followed line by line (backing up on a repeated balance); a gap means a missing or doubled line | "the bank chain" |
| The bank balance | Qonto's own account balance, fetched with the transactions by the daily run (`balances` in entity.json, with its moment); the ledger's bank account at that day | "Qonto's own account balance" |

## The AFAS payload

Field names and limits are AFAS's own: OpenAPI spec "Mutaties" 9.9.12, `POST /connectors/FiEntries`
(github.com/AFASSoftware/OASContent, `OpenApiSpecs/profit/en/Mutaties.json`).

- Header `FiEntryPar.Element.Fields`: `Year`, `Peri` (the month), `UnId` (administration number,
  required in `ledger.afas.unit`), `JoCo` (journal code, `ledger.afas.journals`).
- Lines `Objects.FiEntries.Element[].Fields`: `EnNo` 1, `VaAs` "1" (general ledger; "3" for a creditor, below), `AcNr`, `EnDa`
  (the day AFAS books on), `BpDa` (the document's date), `BpNr` (the voucher number, below), `InId`
  (only when the invoice number fits 12 characters; otherwise it goes in `Ds`), `Ds` (at most 255),
  `AmDe` and `AmCr` (numbers), and `VaId` (the VAT code) on the cost and BTW lines, as in AFAS's own
  purchase examples. A test checks every field against the schema, vendored in
  `test/fixtures/afas-fientries-fields.json`.
- `Peri` is the month: right for an administration with twelve periods. A first financial year that
  runs longer than a calendar year needs its own setting; not built.

Without `ledger.afas.creditor`, payables post to a general-ledger account (`VaAs` 1); map 1600 to one
that accepts postings when AFAS blocks the collective account. Debtors (`VaAs` 2) are not built.

## One pilot creditor and the invoice PDFs

`FiEntries` has no field for a file. AFAS keeps a document as a dossier item (`POST /connectors/KnSubject`),
linked to a purchase invoice by `PiUn`, `PiTp` and `PiId`. A purchase invoice exists only when the
payable goes to a creditor, so both are optional settings in `ledger.afas`:

- `creditor`: the AFAS creditor number as text (at most 16 characters), e.g. `"50000"`. Every purchase
  that owes the supplier (1600, not a private claim on 1700) posts its 1600 line as `VaAs` "3" with
  `AcNr` the creditor; the cost and BTW lines stay on the general ledger. The header carries
  `AuNu: false`, so AFAS never numbers the invoice itself.
- `InId` is our own invoice number, on every line of the purchase: `B` plus the first 8 hex of the
  SHA-256 of the entry id, and `v2`, `v3` for later versions (at most 12 characters; two entries with
  the same number stop the plan). The supplier's own number goes in `Ds` as `(factuur ...)` unless the
  text holds it already.
- A matched bank payment of such a purchase posts its 1600 line on the same creditor and invoice
  number, so AFAS clears the open item and never offers it for payment again. Purchases go before
  payments within a month.
- A reversal keeps the reversed version's `InId`. When a purchase changes, its reversal and its
  payment's reversal net the old invoice to 0, and the new version and the payment again net the new
  invoice to 0: the payment's line names the invoice, so it changes with it.
- `attachments`: `{ "subject_type": <StId>, "bc_id": "<BcId>", "max_bytes": <bytes> }`. `subject_type`
  is the dossier item type for purchase invoices, never guessed; it needs `creditor`. `bc_id` is
  optional; `max_bytes` defaults to 10 MB.

With `attachments`, `fm afas post --send` checks every document before any call: each creditor invoice
that goes now or is in the log, with each document in the company folder its log does not hold for
that invoice number and those bytes. A missing, empty, too large or unreadable file, or one outside the
folder, stops the send with nothing sent. `--no-attachments` posts without documents; a later run
without it uploads them. An invoice with no document in the folder (or only a `taxhacker:` reference)
is a warning. The entries go first, then one `KnSubject` call per document: `StId`, `Ds` (the text,
ending in the tag `[voucher:first 8 hex of the file's SHA-256]`), a link (`DoCRM` true, `SfTp` "11",
`SfId` the creditor, `BcId` when set, `PiUn` the administration, `PiTp` 1, `PiId` our invoice number)
and the file (`FileName`, `FileStream` base64). A test checks every field against
`test/fixtures/afas-knsubject-fields.json`.

The log works as for entries: before each upload `pending_attachment` is written; AFAS's answer moves
it to the entry's `attachments` (bytes, invoice number, `SbId`) and to the history. A refusal clears
it: the entries stay logged, and the next `--send` uploads only the documents left. A lost answer stays
pending; the next `--send` first reads `Profit_Subjects` for the tag (filter "contains" without the
brackets, which a SQL LIKE reads as a character class). Found, it is logged; not found, it goes again.
When AFAS will not show the dossier (401, 403, 404, or no answer), the run stops: uploading without
knowing could put the document there twice. A changed purchase leaves the old invoice's dossier item
in AFAS; its documents go again to the new invoice.

`fm afas check` counts AFAS's lines per general-ledger account, so a creditor line counts on the
collective account (1600, or its mapping), never on the creditor number. With `attachments`, it also
reports per posted creditor invoice which documents AFAS holds by the log, and exits 1 when one is
missing.

`FM_AFAS_BASE_URL` points the client at a test AFAS on this computer (127.0.0.1, localhost or ::1
only, so the token never goes elsewhere); the end-to-end test runs `fm` over HTTP against one.

To confirm on an AFAS test environment before the pilot: the token has `KnSubject` and a GetConnector
`Profit_Subjects` with a `Description` field and `SubjectId`; the `StId` (and `BcId`, if needed) for
purchase invoices, and that `SfTp` "11" with `SfId` the creditor is right; that an insert leaves `SbId`
out (the schema lists it as required, as AFAS's key); that journal 10 with a `VaId` on the cost line
computes the BTW as expected; that `VoucherNo` in `Profit_Transactions_Allocated` is the `BpNr` sent;
that AFAS accepts a reversal and a payment on an existing `InId` at the creditor and nets the open
items as above; and that `AuNu: false` keeps our `InId`.

## Posting to AFAS

`fm afas post <company> --to YYYY-MM [--send]` posts the ledger through that month. Without `--send`
it shows the plan and what blocks it, writes `afas/preview.json` (a preview, never to import by
hand), and sends nothing. With `--send` it needs `FM_AFAS_ENV` (the environment number) and
`FM_AFAS_TOKEN` (an app connector token for this administration only, with `FiEntries` and
`Profit_Transactions_Allocated`, and with `attachments` also `KnSubject` and `Profit_Subjects`), from
the secret store.

- One entry per call: AFAS answers one entry number (`EnNo`) per call, and the log keeps it.
- `afas/posted.json` is the log: per entry its version, voucher, lines and a hash. Keep it in git with
  the books. Before each call the entry is marked pending; after AFAS's answer it is logged. A call
  whose answer was lost (a timeout after AFAS booked) stays pending, and the next `--send` first looks
  its voucher up in AFAS: there, it is logged; not there, it is planned again. Never posted twice.
- Before any call, `--send` reads the vouchers AFAS holds. One of the engine's own shape that the log
  does not know stops the send: the log is missing or old, and is to be restored from git. The check
  counts such lines as the ledger's, so an extra entry shows as a difference.
- AFAS refused, and booked nothing, only on a 4xx or a 500 with AFAS's own error. A gateway's 502, 503
  or 504 may come after a booking: that entry stays pending and is looked up on the next run.
- Voucher numbers (`BpNr`): the entry id, then `id~2`, `id~3` for later versions; a reversal is `R`
  plus the voucher it reverses. A version number is never reused.
- The ledger is rebuilt from the books every run. An entry whose amounts, accounts, codes or date
  changed goes as a reversal (debit and credit swapped, "Correctie: " before the text) and then the
  new version; a new text alone does not. An entry that left the ledger is reversed.
- `ledger.afas.closed_through` ("YYYY-MM"): the last period AFAS has closed. An entry dated in a closed
  period is booked on the first day after it (`EnDa`), keeping its own `BpDa`. `fm afas check` counts the
  ledger by entry date, so a check through a closed month shows such an entry as a difference; check
  through a later month.
- A reversal and its new version go as a pair: at the new version's month, reversal first, and they
  wait together. An entry moved to another month is never left in AFAS twice.
- A month with an entry that has no BTW type waits, with every month after it: AFAS makes its BTW
  return from the VAT codes. A missing VAT code sends nothing at all.
- The opening balance, depreciation and the BTW settlement go along only with `"opening": true`,
  `"depreciation": true` and `"btw_settlement": true` in `ledger.afas`.

`fm afas check <company> --to YYYY-MM` reads `Profit_Transactions_Allocated` for the administration and
compares, per account through that month, AFAS's lines whose voucher is a ledger entry with the ledger
itself: AFAS's own count, not the log. A difference is either not posted yet or something else in
AFAS. Lines booked by anyone else are listed per journal and account. That the read connector's
`VoucherNo` is the `BpNr` sent is to be confirmed on the first test posting; the check says so when no
line matches. Not compared yet: AFAS's `VatAmt` per `VatCode` against the return, until a test
posting shows how AFAS signs it.

`fm afas map <company> <chart.csv>` reads AFAS's chart export (number and name, CSV) and proposes an
AFAS account for each account the ledger uses: by equal name, else by one keyword hit. Several or no
candidates stay open, and a number alone is never taken. The proposal goes to
`afas/mapping-proposal.json`; a person copies `accounts` into `ledger.afas.accounts`.
