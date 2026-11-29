# Story 8.3 — runda fix 2

Profil PG działa na zainstalowanej łatce core-flows, rzeczywistym kontenerze,
module płatności, orkiestratorze Mercura i trasie HTTP `/complete`.
Provider płatności jest testowy; wynik PG nie zastępuje pomiaru Stripe.
Runner sam tworzy i usuwa `gp_story_8_3_reversal_1_test` na localhost:55432.
`DATABASE_URL` wejściowy jest wyłącznie bramką `pg_profile`; runner wylicza URL
własnej bazy z `DB_USERNAME`, `DB_PASSWORD`, `DB_HOST`, `DB_PORT` z env.
Nie zmieniono markerów baz ani procesu gp-test na 9002.

## Odtworzenie PG i mutantów

```bash
cd /home/robsz/prj/GP/GP/backend
set -a
. /home/robsz/prj/GP/infra/gp-test/.env.test
set +a
export GP_MERCUR_DATABASE_URL="${GP_MERCUR_DATABASE_URL/gp_mercur_test/gp_mercur_pg_test}"
export GP_CORE_DATABASE_URL="${GP_CORE_DATABASE_URL/gp_core_test/gp_core_pg_test}"
export DATABASE_URL="$GP_MERCUR_DATABASE_URL" GP_INSTANCE_ID=gp-test
export DB_HOST=localhost DB_PORT=55432
pnpm run test:integration:story-8-3-split-orders-reversal-pg
python3 scripts/test-story-8-3-reversal-mutants.py --profile saga-pg --output-dir ../../_bmad-output/releases/v1.17.0/implementation-artifacts/evidence/8-3/r2/saga-mutants
```

Mutanty wykonywać kolejno, bez równoległego procesu czytającego źródła hooka.
Skrypt wymaga 5/5 PASS przed i po mutacjach oraz czerwonej nazwy właściwego
scenariusza przy przechodzących kontrolach. Przywraca oryginalne bajty w `finally`.
M1 wyłącza reversal, M2 połyka błąd hooka, M3 usuwa warunek captured.
Pozostałe mutanty jednostkowe z rundy 1 zachowują swój zakres dowodowy.

## NEEDS-LIVE-RUN — sesja główna

Stripe S1/S3 i odbiór FR-28/Z-5 nadal wymagają żywego przebiegu; AC1 produktu
nie jest zaliczone samym wynikiem PG. Wykonać dokładne polecenia POST i odczytu
PI z `../r1/live-runbook.md`, sekcje „Stripe test mode — S1” oraz „S3”, na
osobnym procesie testowym; nie restartować zastanego procesu 9002.

Smoke checkoutu po integracji:

```bash
cd /home/robsz/prj/GP
python3 _grow/tools/rls_hook_smoke_harness.py --module store
```

Instalacja łatki została wykonana przez sesję główną przed tą rundą (finding
operatora); w tym worktree nie wykonywano `pnpm install`. Ten zapis nie zamyka
DW-15-505/590 ani nie nadaje statusu PASS żywemu smoke.
