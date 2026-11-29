# Story 5.1 — runda fix 3 (codex, 2026-11-28; wykonanie 2026-11-29)

Źródło: `s1r6-fixfindings-2026-11-28.json["5.1-r3"]`; kopia: `fix-r3-input.json`.
Decyzja PO pkt 43: ACK dopiero po trwałym istniejącym DLQ i alarmie, bez skutku
odmówionej operacji; błędy przejściowe i brak potwierdzonego rollbacku → 500.

| R | Finding | Dyspozycja | Dowód |
|---|---|---|---|
| R-1 | F2 / DW-15-868 OPEN | FIXED | N1 + N2 poniżej. Zamknięcie obejmuje brak PI i trwałe odmowy workflow; nie polega na samym ACK. |
| R-2 | F4 / DW-15-888 OPEN | FIXED | N3 poniżej. |
| R-3 | N1 HIGH | FIXED | Podpisany POST: null/undefined/expanded PI bez id → subject_id=charge.id, payment_intent_id=null, kwota/waluta i alarm, HTTP200 dopiero po zapisie; awaria zapisu →500. Roll-forward CHECK 1779028000000; test PG nowego CHECK i mutantów przygotowany. |
| R-4 | N2 HIGH | FIXED | RefundWorkflowRefusal dla samych odwróconych realizacji oraz niedozwolonej tranzycji; rollback audytu i wcześniejszego UPDATE przed zapisem recovery z entitlement_id/order_id/state. Błąd rollbacku/transient →500 bez recovery. Pętla kontynuuje pozostałe orders i nadaje recovery klucz jednostki; powtórka ACK i dedupe. |
| R-5 | N3 MEDIUM | FIXED | row[k]\|0, ~~row[k], przesunięcia/przypisania → unresolved_dynamic_amount_key. Bitwise zachowuje pochodzenie przez zmienne, właściwości, helpery/parametry, computed binding i destrukturyzację. Boolean kończy propagację. Zwykłe count ze stałym kluczem przechodzą. |
| R-6 | N4 MEDIUM | FIXED | Dokładne BigNumberJS: isFinite/isInteger/zakres i toFixed() bez argumentu, bez toNumber/valueOf. Rzeczywisty GpStripeProviderService → SDK initiate/refund/update: KWD 1234; MAX_SAFE_INTEGER z EXPONENTIAL_AT=2; ułamek/unsafe/NaN/Infinity odmawiają przed SDK. Zależność 9.3.1 zadeklarowana w package i lock, istniejący snapshot bez instalacji. |

6 FIXED / 0 DEFERRED. Maksimum DW sprawdzone: main 775, worktree 1008;
nie przydzielano nowych numerów. Starsze DW-15-948/968/988/1008 pozostają poza tą listą.

## Weryfikacja

- Nowe testy backendu: `stripe-refund-ingress-r3.unit.spec.ts`, `story-5-1-r3-money.unit.spec.ts`.
  Najpierw 10 failed / 6 passed; test dalszej obsługi orders był dodatkowo czerwony.
  Pakiet celowany po fixie: 97/97, w tym nowe 19/19; ostateczne asercje replay 11/11.
- AST: mutanty czerwone przed poprawkami (7, kolejne3, review5 i review2),
  potem pełny pakiet test_validate_money_path_symbol_inventory.py. Szczegóły: fix-r3-ast-*.txt.
  Propagacja nieznanego źródła po symbolach rozszerzona dla bitwise; konwertery
  zachowują dotychczasowy limit odczytu w argumencie i odrębną propagację nazw kwot.
- Pełny backend, zbiorami nazw: `fix-r3-regression.json`; wzorzec nie służy jako dowód regresji.
- Typecheck: `pnpm exec tsc --noEmit -p tsconfig.json` PASS.
- Inwentarz: minor-units-boundary-ast/set-type-parser-ban/envelope-amount-sum-ban,
  architecture-ad-carriers, deferred-work-registry, migration-registry,
  platform-boot-guards/operator-context-carrier, system-market-context-adoption
  i medusa-mercur-dependency-audit. Wyniki w fix-r3-validation.json.
- EOL: package CRLF, lock z zachowanymi czterema zastanymi LF; pozostałe dotknięte
  pliki zachowują LF. Zwykły diff --stat i --ignore-cr-at-eol --stat identyczne.
- Przegląd skilla bmad-build: trzy warstwy; potwierdzone luki naprawione z testami.
  Triage: fix-r3-internal-review.json. To review napraw, nie niezależny odbiór NFR-1.

## NEEDS-LIVE-RUN

Migracja runtime, profil PG (w tym nowe testy obu odmów z rollbackiem), niezależny
pomiar AD-63, populacje, smoke i replay Stripe TEST pozostają dla sesji głównej.
Dokładne polecenia: [fix-r3-live-runbook.md](fix-r3-live-runbook.md).
Nie ingerowano w proces9002. Nie wykonywano pnpm install, merge sprintu ani push.
Super-repo pozostaje niezacommitowane; evidence kopiowane do commita backendu
w `integration-tests/evidence/story-5-1-fix-r3/`.

Pełny unit rundy 3: 5472 passed / 3 failed → 5492 passed / 3 failed; nowe czerwone nazwy: brak.
