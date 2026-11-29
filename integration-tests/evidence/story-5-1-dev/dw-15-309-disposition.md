# DW-15-309 — dyspozycja LOW z review 3.5

| Pozycja | Dyspozycja | Nazwany test / zbiór |
|---|---|---|
| R-3 | IMPLEMENTED; PG NEEDS-LIVE-RUN | `money-single-integer-type-pg.integration.test.ts`: „KU-63.5: cena linii z ułamkiem grosza ('420.5') ⇒ odmowa MissingVoucherLineAmountError, nie obcięcie”; ułamek rozróżnia stary kod obcinający od poprawki |
| R-5 | IMPLEMENTED; PG NEEDS-LIVE-RUN | „DW-15-309 R-5: MissingVoucherLineAmountError w drugiej linii cofa cały skutek jednostki”: poprawna pierwsza linia, wadliwa druga, zero entitlement/voucher/barrier/event_processed po rollback savepointu, nazwany powód utrwalony w audycie |
| R-6 | FIXED | Pełne `pnpm run test:unit`, bez wzorca: `baseline-dev-before.json`, `baseline-dev-after.json`, różnice zbiorów w `baseline-dev-comparison.json`; historyczne `baseline-before.json` z e0962a0a9 zachowane |

Nowy profil PG korzysta z rzeczywistej fabryki workflow przez PG_CONNECTION oraz emisji N=2.
Nie zmieniano historycznego artefaktu v1.16.0 ani jego pomiarów.
