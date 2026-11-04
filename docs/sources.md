# Where each rule comes from

Every rule the engine applies, with the official page that backs it. The pages are from the
Belastingdienst (the Dutch tax authority). They were checked on 6 October 2026. The box rules
were checked again on 4 November 2026 against the
[Toelichting bij de btw-aangifte 2026](https://download.belastingdienst.nl/belastingdienst/docs/toelichting_bij_btw_aangifte_ob0731t63fd.pdf).

If a page changes, the engine is wrong until this file and the code are updated together.
Code: [src/btw.js](../src/btw.js) and [src/form.js](../src/form.js).

## How each booking enters the return

| btw_type | Cost (expense) | Sale (income) | Source |
|---|---|---|---|
| `binnenland` | BTW deducted in 5b | 1a (21%), 1b (9%), 1c (other) | [Hoe vul ik de aangifte in](https://www.belastingdienst.nl/wps/wcm/connect/nl/btw/content/ik-moet-btw-aangifte-doen-hoe-vul-ik-die-in) |
| `verlegd` | Turnover and BTW in 2a, same BTW deducted in 5b | Turnover in 1e, no BTW: the customer pays it | [Hoe werkt btw verleggen](https://www.belastingdienst.nl/wps/wcm/connect/bldcontentnl/belastingdienst/zakelijk/btw/btw_berekenen_aan_uw_klanten/waarover_btw_berekenen/verleggingsregeling/hoe_werkt_btw_verleggen), [Verlegde btw aftrekken](https://www.belastingdienst.nl/wps/wcm/connect/bldcontentnl/belastingdienst/zakelijk/btw/btw_aftrekken/welke_btw_is_aftrekbaar/verlegde_btw_aftrekken) |
| `icl_verwerving` | Turnover and BTW in 4b, same BTW deducted in 5b | Turnover in 3b, no BTW | [Aangifte voor goederen en diensten uit andere EU-landen](https://www.belastingdienst.nl/wps/wcm/connect/bldcontentnl/belastingdienst/zakelijk/btw/zakendoen_met_het_buitenland/goederen_en_diensten_afnemen_uit_andere_eu_landen/aangifte_doen/aangifte-doen-van-goederen-en-diensten-uit-andere-eu-landen) |
| `import` | Turnover and BTW in 4a, same BTW deducted in 5b | (not used) | [Diensten van leveranciers uit niet-EU-landen](https://www.belastingdienst.nl/wps/wcm/connect/bldcontentnl/belastingdienst/zakelijk/btw/zakendoen_met_het_buitenland/zakendoen_buiten_de_eu/aangifte_doen_als_u_zakendoet_buiten_de_eu/aangifte_doen_als_u_diensten_afneemt_van_leveranciers_uit_niet_eu_landen) |
| `export` | Flagged as an error | Turnover in 1e, no BTW | [Hoe vul ik de aangifte in](https://www.belastingdienst.nl/wps/wcm/connect/nl/btw/content/ik-moet-btw-aangifte-doen-hoe-vul-ik-die-in) |
| `vrijgesteld` | No effect | On no box. The guide says of 1e: "Leveringen van goederen en diensten die onder een vrijstelling vallen, hoeft u niet aan te geven." | [Toelichting 2026, vraag 1e](https://download.belastingdienst.nl/belastingdienst/docs/toelichting_bij_btw_aangifte_ob0731t63fd.pdf), [Welke btw is aftrekbaar](https://www.belastingdienst.nl/wps/wcm/connect/bldcontentnl/belastingdienst/zakelijk/btw/btw_aftrekken/welke_btw_is_aftrekbaar/welke_btw_is_aftrekbaar) |
| `niet_aftrekbaar` | No effect: the BTW on the invoice is not deducted. The invoice must carry the customer's full name; food and drink in a restaurant is never deductible | (not used) | [Welke btw mag u niet aftrekken?](https://www.belastingdienst.nl/wps/wcm/connect/bldcontentnl/belastingdienst/zakelijk/btw/btw_aftrekken/welke_btw_is_aftrekbaar/welke_btw_mag_u_niet_aftrekken), [Factuureisen](https://www.belastingdienst.nl/wps/wcm/connect/bldcontentnl/belastingdienst/zakelijk/btw/administratie_bijhouden/facturen_maken/factuureisen/factuureisen) |
| `buitenlandse_btw` | No effect: foreign VAT is never deducted in the Dutch return | (not used) | [Btw terugvragen uit andere EU-landen](https://www.belastingdienst.nl/wps/wcm/connect/bldcontentnl/belastingdienst/zakelijk/btw/zakendoen_met_het_buitenland/btw_terugvragen_uit_het_buitenland/btw_terugvragen_uit_andere_eu_landen) |
| `geen` | No effect | No effect | Outside the scope of BTW: salary, tax payments, transfers between own accounts |

## Rules about amounts and dates

| Rule | What the engine does | Source |
|---|---|---|
| Whole euros on the form | Owed BTW and turnover round down. Deductible BTW (5b) rounds up. 5a and 5c are computed from the rounded figures. The page allows rounding in your favour. | [Btw-bedrag afronden](https://www.belastingdienst.nl/wps/wcm/connect/bldcontentnl/belastingdienst/zakelijk/btw/administratie_bijhouden/facturen_maken/btw-bedrag_afronden) |
| Deadline | The last day of the month after the quarter. | [Uiterste ontvangstdatum aangifte en betaling](https://www.belastingdienst.nl/wps/wcm/connect/bldcontentnl/belastingdienst/zakelijk/internationaal/btw_voor_buitenlandse_ondernemers/btw_aangifte_doen_en_betalen/uiterste_ontvangstdatum_aangifte_en_betaling_btw_aangifte) |
| Reverse-charge BTW | When the document shows no BTW, the engine computes it at the booking's rate (21% if empty). | Same pages as `verlegd`, `icl_verwerving` and `import` |
| Deduction needs a proper invoice | A cost without a document is an open point, and the return stays a draft. | [Voorwaarden bij aftrekken](https://www.belastingdienst.nl/wps/wcm/connect/bldcontentnl/belastingdienst/zakelijk/internationaal/btw_voor_buitenlandse_ondernemers/btw_aftrekken_en_terugvragen/voorwaarden_bij_aftrekken_of_terugvragen_van_btw) |
| Mixed or wrong rates | A booking whose amounts imply neither 21% nor 9% while it claims one of them is an open point. So is a sale at 21% or 9% whose BTW differs from that rate of its turnover by more than 1 cent per 100 euros (rounding per invoice line stays within that). | Engine check, no single page |
| Unbooked sales | Money that came in, with no sales invoice booked and no rule that ignores it, is an open point. It may be turnover the return would miss. | Engine check, no single page |
| Readings not checked | A document the model read that waits in `inbox/review` is an open point in its quarter. With no valid date it is an open point in every quarter. | Engine check, no single page |

## Limits the engine does not cover

1. **Exports and services outside the EU.** The engine puts `export` sales in 1e. The 2026 guide
   says exported goods belong in 3a, and 1e excludes export. A service to a business outside the
   EU that is taxed in that country is on no box at all
   ([source](https://www.belastingdienst.nl/wps/wcm/connect/bldcontentnl/belastingdienst/zakelijk/btw/zakendoen_met_het_buitenland/zakendoen_buiten_de_eu/aangifte_doen_als_u_zakendoet_buiten_de_eu/aangifte_doen_als_u_diensten_levert_aan_afnemers_in_niet_eu_landen)).
   There is no money effect, because none of these boxes carries BTW. Until this is fixed, check
   1e by hand if you export.
2. **Imported goods.** `import` assumes a service. Goods from outside the EU normally pay BTW at
   customs. Book those as `binnenland` with the customs BTW, so it is deducted in 5b. Use `import`
   for goods only with an article 23 permit, which moves the BTW to 4a.
   Source: [Goederen invoeren uit niet-EU-landen](https://www.belastingdienst.nl/wps/wcm/connect/bldcontentnl/belastingdienst/zakelijk/btw/zakendoen_met_het_buitenland/zakendoen_buiten_de_eu/aangifte_doen_als_u_zakendoet_buiten_de_eu/aangifte_doen_als_u_goederen_importeert_uit_niet_eu_landen/aangifte_doen_als_u_goederen_invoert_uit_niet_eu_landen).
3. **Invoice in the company's name.** The engine checks that a document exists. It does not
   check that the invoice names the company. An invoice in a director's own name does not give
   the company a deduction.
4. **Not covered:** the KOR (small-business scheme), the OSS (EU one-stop shop), margin schemes,
   private use corrections, the "suppletie" (correction of a filed return), and 1d.
5. **Not tax advice.** The engine prepares figures and shows every line behind them. A person
   checks and files the return.
