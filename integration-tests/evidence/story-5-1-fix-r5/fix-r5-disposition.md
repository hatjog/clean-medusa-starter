# 5.1 — dyspozycje rundy fix 5

Wejście: lista `5.1-r5` z s1r6-fixfindings-2026-11-28.json.
Kontekst (pierwszy string) sprawdzony na super 3b1619eaa5ceaf21a8676d6c30c66035468d5991
i backend 03c21085beda895afdaf5e35271a8b0b4847ecc1; integracja 5.1 aa7d1f2e67d94b6261f55aaef9973619254f9909.

| ID review | Dyspozycja | Nośnik |
|---|---|---|
| R-1 | FIXED | ku-63-2-mutant.cjs: appendContractEvents → rzeczywisty writer outboxu; kontrola [420,150], mutant [570,570]; sprawdzenie IDs i brakującej instancji. fix-r5-mutant-red.txt, fix-r5-mutant-control.json. |
| R-2 | FIXED | Osiem klas w obu układach backendu; pełna uprząż 322/322, mutant bez nowego prefiksu 10 czerwonych, w tym gitlink → powierzchnia. |
| R-3 | FIXED | Cztery poprawne nazwy powierzchni w story; test rzeczywistego frontmatter i statyczny diff sprzed integracji, bez brakujących deklaracji. fix-r5-smoke-derivation.json. |
| R-4 | FIXED | Unit PO43 refund_link_unresolved: 200 + recovery i alarm z kwotą/walutą, bez emisji/mutacji. Wskazany czerwony test był wyścigiem payment_intent.succeeded: 503 jest zgodne z kodem; poprawiono oczekiwanie markera i replay. Celowane 25/25, runbook refundu 200 zamiast 422. |
| R-5 | FIXED | Trzy symbolowe człony AD-63 existing z historycznym śledzonym red_run_evidence i transitioned_from. Trzy człony PASS; architecture-ad-carriers PASS; nośnik PG required. |
| Obserwacja listy | DEFERRED DW-15-1048 | markets_not_declared (AD-21), joby alarmów/recovery na gp-test; właściciel 8.1. |
| Dodatkowy review | DEFERRED DW-15-1068 | Zastany brak mapowania katalogów webhook/workflow w rejestrze uprzęży, właściciel 2.3. Jawne powierzchnie i osobny replay 5.1 nie zastępują przyszłego automatycznego pokrycia tych klas. |

Wejście: 5 FIXED / 1 DEFERRED + potwierdzony kontekst (wszystkie 7 stringów).
Łącznie dwa nowe nośniki DW, drugi z dodatkowego przeglądu.

Pełne wyniki unit obu pomiarów i wszystkie nazwy/statusy są w fix-r5-unit-before.json
i fix-r5-unit-after.json; różnica zbiorów czerwonych w fix-r5-regression.json.
Celowane testy nie są podstawą wniosku o braku regresji.
Python AST/PG/nośniki 293/293; uprząż 322/322; tsc PASS.
Bramki i granice pomiaru: fix-r5-validation.json. Triage i potwierdzenie review:
fix-r5-internal-review.json.

Zapis autora poprawek nie jest niezależnym odbiorem NFR-1. Profil PG, populacje,
smoke i podpisany replay pozostają NEEDS-LIVE-RUN dla sesji głównej.
Dokładne polecenia: Completion Notes story i fix-r5-live-runbook.md.
Źródła backendu poza dwoma plikami testów bez zmian; końce linii zachowane.
Nie zmieniano sprint-status.yaml, procesu na 9002 ani obcych procesów.
Commitowana kopia dowodów i patch super-repo: GP/backend/integration-tests/evidence/story-5-1-fix-r5/.
Super-repo pozostawione do commita przez sesję główną.
