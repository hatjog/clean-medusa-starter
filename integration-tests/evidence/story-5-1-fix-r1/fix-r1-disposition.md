# Story 5.1 — dyspozycje rundy fix codex (2026-11-28; wykonanie 2026-11-29)

Źródło: `s1r6-fixfindings-2026-11-28.json["5.1-r1"]`, 13 pozycji.
Numer R odpowiada kolejności w tej liście; identyfikatory obu recenzentów zachowano.
Praca wyłącznie w gałęzi story. Sprint nie był scalany. Backend na wejściu czysty,
HEAD `cf8185cfada8f980e1bfb9c583ca0a28298bf999`; super HEAD
`76bb5346c72d7af0b5ba82be6ee78ffd64df5382`. Istniejących różnic gitlinków storefront/vendor nie zmieniano.

| R | ID review | Dyspozycja | Dowód / pozostałość |
|---|---|---|---|
| R-1 | C-1 | DEFERRED DW-15-848 | Rzeczywisty upstream zaokrągla KWD 1234 → 1240; konieczna migracja metod providera wraz z testem SDK, nie sam helper. |
| R-2 | C-2 | DEFERRED DW-15-868 | Częściowy refund nadal 422; sam ACK bez śladu utraciłby recovery, a usunięcie warunku wykonałoby pełne revoke. |
| R-3 | C-3 | FIXED | Klucz koperty refundu obejmuje order_id; cztery czerwone przypadki R-3/R-7 przed zmianą, testuje też odbiór dwóch emisji przez deduplikującego konsumenta. |
| R-4 | C-4 | FIXED | Przepływ wyników funkcji/arrow, przeciążeń i stałych kluczy po symbolu, z kontrolą aliasu; `ast-red.txt` → `ast-green.txt`. |
| R-5 | C-5 | FIXED | Akumulacja total=total+amount oraz interpolowany SQL rozwiązujący stałe symbole; wspólny test AST. |
| R-6 | C-6 | FIXED | Assembler nie modyfikuje raportów; wrapper wiąże świeże raporty hashem przed/po wykonaniu; testy drift i niezmienności starych raportów. |
| R-7 | K-M1 | FIXED | Wymagana kwota paid/refund odmawia przed acquire/transakcją/dedupe; nie ingeruje w przyszłe przepięcie emisji 4.3 do outboxu. |
| R-8 | K-M2 | DEFERRED DW-15-868 | Wspólna dyspozycja z C-2; jawny kontrakt trwałego zapisu ingressu bez rozwiązanej tożsamości rynku. |
| R-9 | K-M3 | DEFERRED DW-15-888 | Część wyników helperów i kluczy stałych naprawiona R-4/R-5; gross/net, nieznany klucz, Math/bitwise i arytmetyka producentów pozostają. |
| R-10 | K-M4 | DEFERRED DW-15-848 | Wspólna migracja providera i czterech formaterów, wykładnik z jednej tabeli. |
| R-11 | K-M5 | DEFERRED DW-15-908 | Wersja v2 zdarzenia retencji, schemat, katalog i konsumenci; v1 nie zmieniony pod istniejącym numerem. |
| R-12 | K-M6 | FIXED | Wszystkie 4 nośniki AD-63 ponownie required; usunięto pozorny red baseline. Runbook używa gp_mercur_pg_test/gp_core_pg_test i unset GP_INSTANCE_ID. |
| R-13 | K-L1..L4 | DEFERRED DW-15-928 | Każda składowa LOW nazwana w DW, w tym mutant buildera zamiast postingu; fix R-6 nie jest dowodem PG. |

6 pozycji FIXED, 7 DEFERRED w 5 nowych nośnikach DW. Odroczenia rejestrują otwarte
wady i ich ryzyka, bez akceptacji ryzyka przez agenta. AC1/AC2/AC3/AC4 pozostają partial;
nie ogłaszać całej story done ani pomiaru PG/smoke jako PASS.

Pełne pakiety jednostkowe mierzone tą samą komendą i środowiskiem, bez wzorca;
wzorzec użyty tylko dla czerwieni i iteracji R-3/R-7. Przed zmianą workflow zamrożony
przez cały pomiar baseline. Zbiory nazw i różnica w `fix-r1-regression.json`.
Pełne raporty wykonania lokalne `/tmp/story-5-1-fix/before.json` i `after.json`;
w evidence śledzone są zbiory nazw/totals, bez URI i sekretów środowiska.

PG, populacja i smoke w żywym procesie: **NEEDS-LIVE-RUN**. Dokładne polecenia:
[runbook-live.md](runbook-live.md). Procesów 9002 i pozostałych nie restartowano ani nie zabijano.
Super-repo pozostaje bez commita; kopia nośników rundy jest commitowana w backendzie.

Dodatkowy przegląd diffu przez blind_hunter, edge_case_hunter i verification_gap:
[fix-r1-internal-review.json](fix-r1-internal-review.json). Poprawiono 11 punktów,
w tym predykaty niebędące kwotą, stałe wyrażenia kluczy, przeciążenia, zagnieżdżone
sumy i forEach. Kontrole evidence obejmują nieudany nowy pomiar, mieszane run_id,
hashe raportów, środowisko i kod wykonujący pomiar. Wzmocnienie asercji replay w
czterech nowych testach wykonano też osobno po tej korekcie (`fix-r1-backend-replay-green.txt`).


Walidacja rundy: 217/217 testów Python; 73/73 testy workflow/refund oraz 4/4 wzmocnione
asercje replay. Typecheck `pnpm exec tsc --noEmit -p tsconfig.json` PASS. Pełny pakiet unit
przed: 5157 passed / 7 failed / 39 skipped (5203); po: 5162 passed / 6 failed / 39 skipped (5207).
Nowe czerwone nazwy: **brak**; usunięta czerwień to timeout zastanego startup guard.
Dowód: [fix-r1-regression.json](fix-r1-regression.json).
Bramki AST 3/3 PASS; architecture-ad-carriers PASS; deferred-work-registry PASS (439 open).
Nośnik PG nadal NEEDS-LIVE-RUN (rc=2), nie PASS.
