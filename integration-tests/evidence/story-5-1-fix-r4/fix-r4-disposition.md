# Story 5.1 — runda fix 4 (codex, 2026-11-28; wykonanie 2026-11-29)

Wejście: `s1r6-fixfindings-2026-11-28.json["5.1-r4"]`, jedna pozycja N5 HIGH.

| R | Finding | Dyspozycja | Test / nośnik |
|---|---|---|---|
| R-1 | N5 — timeout Knex ROLLBACK przepuszcza RefundWorkflowRefusal | FIXED | `stripe-refund-ingress-r3.unit.spec.ts`: obie odmowy, rzeczywisty timeout 5000 ms, wcześniejszy UPDATE i audyt, 500 bez recovery/alarmu także po spóźnionym ACK; dwa czerwone przed fixem. |

1 FIXED / 0 DEFERRED w wejściu. Backend kończy refund jawnie: rollback bez
argumentu, następnie potwierdzone rozwiązanie `executionPromise`. Dopiero wtedy
ponownie rzuca odmowę biznesową. Timeout (Knex odrzuca `undefined`) lub błąd SQL
daje zwykły błąd infrastruktury — ingress nie zapisuje deterministycznego recovery.
Obserwacja obietnicy jest podpięta przed handlerem, aby odrzucenie było obsłużone.
COMMIT ma osobną kontrolę wyniku; poza `payment.refunded` pozostaje dotychczasowy
callbackowy kontrakt Knex. Ścieżka PgPool już wymagała udanego ROLLBACK.

Dowód czerwony: [fix-r4-red.json](fix-r4-red.json), [fix-r4-red.txt](fix-r4-red.txt).
Kontrola poprawna: opóźniony ACK przed timeoutem — żadnego recovery ani odpowiedzi
przed potwierdzeniem; po nim stan uprawnienia ACTIVE, brak audytu i jeden recovery/alarm.
Testy sprawdzają też oba błędy SQL rollbacku z wcześniejszą mutacją oraz COMMIT sukces/błąd.
Naprawiono model UPDATE: wiązania Knex są uporządkowane w kolejności SQL, nie numerów
parametrów źródłowego zapytania. Poprzedni test nie dowodził zmiany właściwego wiersza.

Mutant ignorujący wynik rollbacku czerwieni oba testy timeoutu
([raport](fix-r4-mutant-rollback.json), [patch](fix-r4-mutant-rollback.patch)).
Mutant ignorujący wynik COMMIT czerwieni test jego błędu
([raport](fix-r4-mutant-commit.json), [patch](fix-r4-mutant-commit.patch)).
Mutanty uruchomiono przez tymczasowe mapowanie modułu na kopię źródła z jedną zmianą;
importy rozwiązują te same moduły. Pełne pomiary przed/po nie używają mapowania ani wzorca.

Pełny unit przed: 5492 passed / 3 failed / 39 skipped (5534); po: 5499 passed / 3 failed / 39 skipped (5541). Nowe czerwone nazwy: **brak**.
Testy celowane na rzeczywistym pliku produkcyjnym: 150/150 PASS.
Python: 245/245 PASS; tsc, architecture-ad-carriers, deferred-work-registry i trzy
człony AST PASS. Dowody: [regresja](fix-r4-regression.json),
[testy celowane](fix-r4-targeted.json), [walidacja](fix-r4-validation.json).
Pełne źródło produkcyjne pozostawało niezmienione do końca baseline; kandydat
był weryfikowany poza drzewem źródeł. Końcowy pełny pakiet ma zamrożone źródło fixu.

Dodatkowy zastany problem żywotności puli po niepotwierdzonym rollbacku ma osobny
nośnik **DW-15-1028** (max(main=798, worktree=1008)+20). Nie odracza N5.
Fixture HTTP używa rzeczywistego Knex i własnego sterownika, ale nie modeluje kolejki
RESET rzeczywistego node-pg ani liczby wolnych zasobów puli. Tej zdolności nie deklarujemy.
Trzy warstwy review i triage: [fix-r4-internal-review.json](fix-r4-internal-review.json).

PG/populacje/smoke/replay: **NEEDS-LIVE-RUN** —
[dokładne polecenia](fix-r4-live-runbook.md). AD-63 nadal required; autor nie wykonuje
niezależnego pomiaru NFR-1 i nie zatwierdza rolloutu. Bez zmian EOL, bez pnpm install,
bez operacji na procesie 9002, bez merge/push/PR i bez zmiany sprint-status.
