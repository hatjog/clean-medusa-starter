# Story 5.1 — evidence rundy fix codex 2026-11-28 (wykonanie 2026-11-29)

Snapshot po końcowych pomiarach, przed commitem. Produktowa zmiana jest w tym samym
commicie backendu co te nośniki. Finalne SHA wpisano w kanonicznym story super-repo.
Super-repo pozostaje niezacommitowane na jawne polecenie operatora.

`fix-r1-input.json` zachowuje wszystkie 13 pozycji wejścia; `fix-r1-dispositions.json`
rozlicza 6 FIXED i 7 DEFERRED. `fix-r1-regression.json`: pełny pakiet przed/po,
0 nowych czerwonych nazw. Sześć pozostałych czerwonych nazw jest stanem zastanym.

`super-repo-fix.patch.gz` (odczyt: `gzip -dc super-repo-fix.patch.gz`) archiwizuje zmiany narzędzi, dokumentacji i rejestru DW;
nowy wrapper pomiarowy jest dołączony osobno. To nośnik odtworzenia zmian do commita
sesji głównej; nie zastosowano patcha na innym checkoutcie ani nie scalano sprintu.
PG, populacja i smoke pozostają NEEDS-LIVE-RUN; polecenia w `runbook-live.md`.
Nie ma URI z hasłem ani sekretów środowiska.
