# Story 5.1 — runda fix 2, 2026-11-29

Źródło: s1r6-fixfindings-2026-11-28.json[5.1-r2], sześć pozycji. Rola Dev.
To dyspozycja fixu, nie akceptacja PO ani niezależny pomiar NFR-1.

| R | Pozycja | Dyspozycja | Dowód |
|---|---|---|---|
| R-1 | M-0 | FIXED | Merge fe4447dde86c908a0b570468ffa35fe23a8ba060. Kwota odmawia przed tx; AD-53 i zgodność instancji przed acquire. Wszystkie koperty w outboxie; per-line amount i klucz refundu z order_id. Zachowane testy 11.1/11.2. Cztery pliki Python scalone w drzewie, super bez commita i bez zapisu indeksu. |
| R-2 | DW-15-848 | FIXED, DW resolved | Rzeczywisty GpStripeProviderService i zainstalowany StripeBase ze stubem SDK: KWD 1234, JPY 1000 na initiate/refund/update, retrieve/webhook z właściwym polem. Cztery formatery i builder maila przez ISO numeric-minor. money-red: 12 red, następnie focused PASS. |
| R-3 | DW-15-868 | FIXED, DW resolved | Każda klasa odmowy: podpisany HTTP pod hookiem = 200 po istniejącym DLQ + alert_delivery, zero mutacji uprawnienia. Jeden stały INSERT-only bez RETURNING, RLS instancji. GET /admin/operator/refund-recovery przez runOperatorRoute. Mutant bez zapisu = 9 red. Realny PG mierzy atomowość, rollback alarmu, RLS i handler. Niepoprawnej kwoty nie zastępujemy zerem: minor null, oryginał w amount_minor_raw. |
| R-4 | DW-15-888 | FIXED, DW resolved | PI/extend odmawia ułamka; cancellation/no-show: dokładna proporcja, half-up. FX i ceil LNE całkowite. AST obejmuje provider/delivery, gross/net, Math alias/destrukturyzacja, bitowe/unary/przypisania. Nieznany klucz = nazwany FAIL unresolved_dynamic_amount_key, z dokumentacją. 10 red mutantów przed fixem, wszystkie testy AST green po fixie. |
| R-5 | DW-15-908 | FIXED, DW resolved | v2 amount_minor:integer + currency, schema/example/catalog, v1 nietknięty. Waluta z vouchera albo snapshotu przed mutacją. Realny PG store i adapter outboxu zapisują KWD v2. Brak subskrypcji GP v1 w inwentarzu. |
| R-6 | DW-15-928 LOW | DEFERRED DW-15-948 | E-c; null snapshotPolicy, ACTIVE podczas recovery mostu, pusty refund market i mutant prawdziwego postingu nie są deklarowane zamknięte. Starszy nośnik pozostaje otwarty. |

Lista wejściowa: 5 FIXED / 1 DEFERRED. Dodatkowe nośniki z review:
DW-15-968 — zastana kompensacja outboxu 4.3; DW-15-988 — zastany scope.market_id assignment w bramce 4.3;
DW-15-1008 — rozszerzenie istniejącego dwukrokowego propose/approve 11.3 na DLQ instancji.
Odczyt ops jest dostępny; nie dodano bocznego endpointu zamknięcia omijającego 11.3.

## Walidacja

Pełny unit PRZED: zamrożona kopia semantycznego scalenia, komplet specs/gp-ops i super-repo;
żadnego archiwum backendu bez kontekstu. PO: pełny pakiet bez filtra, identyczny env i polecenie.
Zbiory nazw i plików oraz digest źródeł: fix-r2-regression.json. Przebiegi pośrednie diagnostyczne.

Profil PG: 12/12 PASS, dwie suity, gp_mercur_pg_test/gp_core_pg_test, unset GP_INSTANCE_ID przed Jest.
Jest to pomiar autora, nie odbiór NFR-1 ani żywy gp-test. Celowane backend 374/374; Python
AST/PG/contracts 227/227; boot-guards osobno; tsc PASS. EOL zachowane per linia: zwykły stat =
ignore-cr-at-eol stat. Bramki architecture, deferred, migrations, events, adoption i operator PASS.
Pool allowlist: SKIP przy niedokończonym gitlinku super; ponawia sesja główna po jego scaleniu.

AD-63 pozostaje required. Niezależny pomiar, populacja środowisk i smoke żywego HTTP:
NEEDS-LIVE-RUN — [polecenia](fix-r2-live-runbook.md). Brak pnpm install, restartów/kill 9002,
edycji sprint-status lub starszych artefaktów. Cudze zmiany zachowane.

## Triage trzech warstw review

| Uwaga | Dyspozycja |
|---|---|
| Subject adapter nie zna v2 | PATCH: dispatch v1/v2 i realny PG |
| Webhook zawsze bierze intent.amount | PATCH: wybór pól upstream; trzy testy SDK |
| Brak payload market odmawia | REJECT jako regresja 5.1: AD-53 wymaga legalnego kontekstu; zapis instancji 4.3 ma nośnik |
| Kompensacja pozostawia outbox | DEFER DW-15-968, zastana 4.3 |
| Migracja bez rejestru | PATCH: stamp 1779026000000, gate PASS |
| Operatorski odczyt/zamknięcie | PATCH odczytu; zamknięcie 11.3 DEFER DW-15-1008 |
| Niekanoniczna publikacja payment_audit.canceled usunięta | REJECT jako regresja 5.1: scalana 4.3, brak kontraktu i konsumenta; trwały audit zachowany |
| Notacja 1e-7 | PATCH: dokładny parser racjonalny, test LNE |
| Unary/compound bitwise, destrukturyzacja Math | PATCH: mutanty AST |
| Późniejsze przypisanie scope.market_id | DEFER DW-15-988, zastana 4.3 |
| Waluta retencji tylko w pamięci | PATCH: snapshot bez waluty + voucher KWD + realny PG/outbox |
| Brak testu waluty buildera maila | PATCH: KWD/JPY w produkcyjnym builderze |
| Rounding FX/ceil bez ułamka | PATCH: rollingVolumeLNE 1×1.5, 101×0.8 i 1e-7 |
| O5 nie zna równoważnych polityk | PATCH bramki: dwa zamknięte kształty ADR-253/269, CHECK NULL w rekordzie instancji, mutanty role/scope/command/shape; bez ogólnego wyjątku SQL |
