# Story 5.1 r4 — NEEDS-LIVE-RUN

Poniższe wykonuje sesja główna z katalogu głównego worktree, na kodzie zawierającym
fix r4. Autor nie uruchamiał profilu PG, migracji runtime ani operacji na procesie 9002.
Żaden wynik unit nie zastępuje niezależnego pomiaru NFR-1; AD-63 pozostają required.

```bash
set -a
. /home/robsz/prj/GP/infra/gp-test/.env.test
set +a
export GP_INSTANCE_ID=gp-test
export GP_STORY_5_1_EVIDENCE="$PWD/_bmad-output/releases/v1.17.0/implementation-artifacts/evidence/5-1"
export DATABASE_URL="$(python3 -c 'import os; from urllib.parse import urlsplit; u=urlsplit(os.environ["GP_MERCUR_DATABASE_URL"]); print(u._replace(path="/gp_mercur_pg_test").geturl())')"
pnpm -C GP/backend run test:integration:story-5-1-money-single-integer-type-pg --json --outputFile="$GP_STORY_5_1_EVIDENCE/fix-r4-pg.json"
unset GP_INSTANCE_ID
export GP_MERCUR_DATABASE_URL="$(python3 -c 'import os; from urllib.parse import urlsplit; u=urlsplit(os.environ["GP_MERCUR_DATABASE_URL"]); print(u._replace(path="/gp_mercur_pg_test").geturl())')"
export GP_CORE_DATABASE_URL="$(python3 -c 'import os; from urllib.parse import urlsplit; u=urlsplit(os.environ["GP_CORE_DATABASE_URL"]); print(u._replace(path="/gp_core_pg_test").geturl())')"
export DATABASE_URL="$GP_MERCUR_DATABASE_URL"
python3 "$GP_STORY_5_1_EVIDENCE/measure-pg-evidence.py"
python3 "$GP_STORY_5_1_EVIDENCE/assemble-pg-evidence.py" --root . --measured-by main-session
python3 _grow/tools/validate_money_path_pg_profile.py --root . --check money-single-integer-type
```

Smoke/populacje i replay TEST, po przywróceniu env runtime; bez restartu procesu:

```bash
set -a
. /home/robsz/prj/GP/infra/gp-test/.env.test
set +a
export DATABASE_URL="$GP_MERCUR_DATABASE_URL" GP_INSTANCE_ID=gp-test
python3 _grow/tools/rls_hook_smoke_harness.py --module all --repo-root . --backend-root GP/backend --base-url http://127.0.0.1:9002 --backend-pid "$GP_SMOKE_BACKEND_PID" --server-log "$GP_SMOKE_SERVER_LOG" --story-file _bmad-output/releases/v1.17.0/implementation-artifacts/5-1-jeden-typ-kwotowy-i-zero-float.md --diff-base c1a32e97bb393570a472f6b8fd315cf57bdf8e07 --json-out "$GP_STORY_5_1_EVIDENCE/fix-r4-smoke-live.json"
GP_REFUND_BRIDGE_POPULATION_OUT="$GP_STORY_5_1_EVIDENCE/refund-no-bridge-population.json" pnpm -C GP/backend exec medusa exec ./packages/api/src/scripts/story-5-1-refund-bridge-population.ts
stripe events resend "$GP_STRIPE_REFUND_EVENT_ID" --webhook-endpoint "$GP_STRIPE_WEBHOOK_ENDPOINT_ID"
```

Oczekiwane: trwała odmowa workflow daje recovery/alarm i 200 dopiero po potwierdzonym
rollbacku; błąd SQL/timeout rollbacku daje 500 bez recovery odmowy. Replay zachowuje
deduplikację. Środowiskowego wstrzyknięcia błędu ROLLBACK nie wykonujemy na obcych
połączeniach; deterministyczny test N5 kontroluje własny sterownik Knex.
Cykl życia zasobu puli po zawieszeniu ma odrębny nośnik DW-15-1028.

Jeżeli pomiar wymaga SM-1, zapisuje wyłącznie własny fragment schematu
gp.sm1.population-fragment/1 w evidence/populacje/sm-1-powierzchnie.d/<klasa>.json,
potem `python3 _grow/tools/rls_hook_smoke_harness.py --assemble-population`.
Runda r4 nie zmienia fragmentów ani złożonej populacji.
