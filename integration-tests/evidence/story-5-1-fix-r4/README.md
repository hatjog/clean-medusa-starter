# Story 5.1 — evidence rundy fix 4

Commitowana kopia `fix-r4-*` z artefaktów super-repo v1.17.0; zgodność bajtów
wiąże `manifest.json`. N5: 1 FIXED / 0 DEFERRED; dodatkowy zastany problem puli
ma nośnik DW-15-1028. Pełny unit: 5534 → 5541 testów, identyczne 3 czerwone nazwy,
nowych brak. Testy celowane 150/150, Python 245/245, tsc i bramki deterministyczne PASS.

- `fix-r4-disposition.md`: dyspozycja i ograniczenia pomiaru.
- `fix-r4-regression.json`: pełne zbiory nazw czerwonych, pliki suit i hashe źródeł.
- `fix-r4-red.*`: przed fixem dwa testy timeoutu dostają 200 i recovery zamiast 500.
- `fix-r4-targeted.json`: 150 testów na końcowym pliku produkcyjnym.
- `fix-r4-mutant-*.json` i `.patch`: mutant rollbacku (2 czerwone) i COMMIT (1 czerwony).
- `fix-r4-validation.json`: typecheck oraz walidatory, profil PG NEEDS-LIVE-RUN.
- `fix-r4-internal-review.json`: trzy warstwy autorskiego review i triage.
- `fix-r4-live-runbook.md`: dokładne komendy dla sesji głównej.

To dowód unit z rzeczywistym Knex i kontrolowanym własnym sterownikiem, nie pomiar
żywej bazy ani obsługi kolejki node-pg. NFR-1 i checkpoint PO pozostają do odbioru.
