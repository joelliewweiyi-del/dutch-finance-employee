# The ledger and the AFAS export

`fm journal <company> [--from YYYY-MM-DD] [--to YYYY-MM-DD] [--afas <folder>]` turns the books into a
double-entry ledger and writes `reports/grootboek-<to>.md`: the checks, what is not right yet, the
balance sheet, the profit and loss and the trial balance. With `--afas` it also writes one AFAS
Profit FiEntries payload per journal per month. **Nothing is sent**: posting is a separate,
approved step.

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
  required in `ledger.afas.unit`), `JoCo` (journal code).
- Lines `Objects.FiEntries.Element[].Fields`: `EnNo` (the entry's number within the payload, required by the
  schema), `VaAs` "1" (general ledger), `AcNr`, `EnDa`, `BpDa`,
  `BpNr` (the booking or bank line id, at most 32), `InId` (only when the invoice number fits 12
  characters; otherwise it goes in `Ds`), `Ds` (at most 255), `AmDe` and `AmCr` (numbers), and `VaId`
  (the VAT code) on the cost and BTW lines, as in AFAS's own purchase examples.
- `--afas` writes nothing while a BTW type has no `VaId` in `ledger.afas.vat`: AFAS makes its own BTW
  return from those codes. A test checks every field against the schema, vendored in
  `test/fixtures/afas-fientries-fields.json`.
- The depreciation entries go along only with `"depreciation": true`; AFAS's own fixed-asset module may
  write the assets off instead. The quarter's BTW settlement goes along only with
  `"btw_settlement": true`: AFAS settles BTW itself from the VAT codes.
- `Peri` is the month: right for an administration with twelve periods. A first financial year that
  runs longer than a calendar year needs its own setting; not built.

Not built yet: creditor and debtor numbers (`VaAs` 2 and 3), so payables post to a general-ledger
account; map 1600 to one that accepts postings when AFAS blocks the collective account.

## Posting to AFAS

`fm afas post <company> --to YYYY-MM [--send]` posts the ledger through that month. Without `--send`
it writes the payloads to `afas/outbox/` and sends nothing. With `--send` it needs `FM_AFAS_ENV` (the
environment number) and `FM_AFAS_TOKEN` (an app connector token for this administration only), from
the secret store.

- One entry per call: AFAS answers one entry number (`EnNo`) per call, and the log keeps it.
- `afas/posted.json` is the log: per entry the lines AFAS accepted and a hash. It is written after
  each accepted call, so a refusal half way leaves a log that holds exactly what AFAS holds; the next
  run goes on from there.
- The ledger is rebuilt from the books every run. An entry whose lines changed (a bank line that
  leaves 1900 Vraagposten once its invoice is booked) goes as a reversal (`BpNr` "R" + id, debit and
  credit swapped, "Correctie: " before the text) and then the new version. An entry that left the
  ledger is reversed. A reversal is dated in the period of what it reverses; AFAS refuses a closed
  period, and the run stops with AFAS's message.
- A month with an entry that has no BTW type waits, with every month after it: AFAS makes its BTW
  return from the VAT codes. A missing VAT code sends nothing at all.
- The opening balance, depreciation and the BTW settlement go along only with `"opening": true`,
  `"depreciation": true` and `"btw_settlement": true` in `ledger.afas`.

`fm afas check <company>` reads `Profit_Transactions_Allocated` for the administration and compares
AFAS's lines that carry the log's voucher numbers with the log, per period and account. Lines booked
by anyone else are listed per journal, period and account. That the read connector's `VoucherNo` is
the `BpNr` sent is to be confirmed on the first test posting; the check says so when no line matches.

`fm afas map <company> <chart.csv>` reads AFAS's chart export (number and name, CSV) and proposes an
AFAS account for each account the ledger uses: by equal name, else by one keyword hit. Several or no
candidates stay open, and a number alone is never taken. The proposal goes to
`afas/mapping-proposal.json`; a person copies `accounts` into `ledger.afas.accounts`.
