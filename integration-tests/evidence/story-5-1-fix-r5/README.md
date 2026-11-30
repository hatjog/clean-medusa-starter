# Story 5.1 — dowody rundy fix 5

Kopia dowodów autora poprawek z katalogu evidence/5-1 super-repo.
Pełne pomiary unit (bez wzorca): 5499/3/39 → 5500/2/39, nowe czerwone nazwy: brak.
Zestawy nazw i te same 405 plików: fix-r5-regression.json; wszystkie asercje/statusy: fix-r5-unit-before.json i fix-r5-unit-after.json.
Celowane webhooki 25/25; uprząż 322/322; Python AST/PG/nośniki 293/293; tsc PASS.

`super-tools-and-carriers.patch` archiwizuje zmiany narzędzi, mapy AD, rejestru DW i manifestu;
nie obejmuje metadanych story/review dopisywanych po commicie. Aktualny runbook jest dołączony osobno.
KU-63.2 ma kontrolę produktu [420,150] i mutanta [570,570] przez rzeczywisty writer outboxu.
Stary skrypt uruchomiony z samą obserwacją stderr i bez zmiany asercji pokazuje observed_amounts: [].
DW-15-1048 (8.1) i DW-15-1068 (2.3) zachowują zastane pozostałości.

To zapis Dev, nie niezależny odbiór NFR-1. PG/populacja/smoke/podpisany replay NEEDS-LIVE-RUN.
Dokładne komendy: fix-r5-live-runbook.md i Completion Notes story w super-repo.
