# The ledger and the AFAS export

`fm journal <company> [--from YYYY-MM-DD] [--to YYYY-MM-DD] [--afas <folder>]` turns the books into a
double-entry ledger and writes `reports/grootboek-<to>.md`: the checks, what is not right yet, the
balance sheet, the profit and loss and the trial balance. With `--afas` it also writes one AFAS
Profit FiEntries payload per journal per month. **Nothing is sent**: posting is a separate,
approved step.

The ledger is a draft for the accountant. The chart and the depreciation term are theirs to set.

## How each item is booked

| Item | Journal | Debit | Credit |
|---|---|---|---|
| A Dutch purchase (binnenland) | inkoop | cost account (without BTW), 1520 Voorbelasting | 1600 Crediteuren, or 1700 Te betalen declaraties when paid privately (`paid_by` or a claim) |
| A reverse-charge purchase (verlegd, icl_verwerving, import) | inkoop | cost account, 1520 Voorbelasting | 1510 Btw verlegd af te dragen, 1600 or 1700 |
| Non-deductible BTW, foreign VAT, exempt | inkoop | cost account, total | 1600 or 1700 |
| A purchase on category `inventaris` | inkoop | 0210 Inventaris | as above; then 36 monthly memoriaal entries: 4800 Afschrijvingen / 0219 |
| A sale | verkoop | 1300 Debiteuren | 8000 Omzet, 1500 Btw af te dragen |
| A bank line matched to a booking | bank | 1600 (or bank, for money in) | bank (or 1300); a difference goes to 4900 Koersverschillen |
| A claim payout | bank | 1700 | bank |
| A payment to the Belastingdienst | bank | 1550 Btw betaald | bank |
| A bank line with no document | bank | 1900 Vraagposten | bank, until the document is booked |

The cost account comes from the counterparty's category in `rules.csv` (`software` 4000, `compute`
and `hosting` 4010, `telecom` 4020, `marketing` 4300, `representatie` 4310, `advies` 4400,
`administratie` 4410, `bankkosten` 4500, `belastingen` 4600, `uitbesteed_werk` 4700, `inkopen` 7000).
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
| BTW per ended quarter | `computeReturn` 5a and 5b, to the cent | "the BTW accounts of each quarter equal the return's 5a and 5b" |
| Bank balance | the bank's own balance, followed line by line; a gap means a missing or doubled line | "the bank check follows the bank's own balances" |
| Balance sheet | assets = liabilities + equity | same test file |

## The AFAS payload

Field names and limits are AFAS's own: OpenAPI spec "Mutaties" 9.9.12, `POST /connectors/FiEntries`
(github.com/AFASSoftware/OASContent, `OpenApiSpecs/profit/en/Mutaties.json`).

- Header `FiEntryPar.Element.Fields`: `Year`, `Peri` (the month), `UnId` (administration number,
  required in `ledger.afas.unit`), `JoCo` (journal code).
- Lines `Objects.FiEntries.Element[].Fields`: `VaAs` "1" (general ledger), `AcNr`, `EnDa`, `BpDa`,
  `BpNr` (the booking or bank line id, at most 32), `InId` (only when the invoice number fits 12
  characters; otherwise it goes in `Ds`), `Ds` (at most 255), `AmDe`, `AmCr`, and `VaId` (the VAT code)
  on the cost and BTW lines.
- A BTW type without a `VaId` in `ledger.afas.vat` is reported as not ready: AFAS makes its own BTW
  return from those codes.

Not built yet: creditor and debtor numbers (`VaAs` 2 and 3), so payables post to a general-ledger
account; map 1600 to one that accepts postings when AFAS blocks the collective account.
