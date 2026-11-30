# Story 5.1 r2 — NEEDS-LIVE-RUN, sesja główna

Wykonaj po integracji backendu i gitlinka. Nośniki AD-63 pozostają required do niezależnego
pomiaru aktualnych źródeł. Pomiar Dev nie jest odbiorem NFR-1. Runda nie zmienia procesu 9002.

Profil PG i niezależny pomiar, z katalogu worktree:

```bash
set -a
. /home/robsz/prj/GP/infra/gp-test/.env.test
set +a
unset GP_INSTANCE_ID
export GP_MERCUR_DATABASE_URL="$(python3 -c 'import os; from urllib.parse import urlsplit; u=urlsplit(os.environ["GP_MERCUR_DATABASE_URL"]); print(u._replace(path="/gp_mercur_pg_test").geturl())')"
export GP_CORE_DATABASE_URL="$(python3 -c 'import os; from urllib.parse import urlsplit; u=urlsplit(os.environ["GP_CORE_DATABASE_URL"]); print(u._replace(path="/gp_core_pg_test").geturl())')"
export DATABASE_URL="$GP_MERCUR_DATABASE_URL"
export GP_STORY_5_1_EVIDENCE="$PWD/_bmad-output/releases/v1.17.0/implementation-artifacts/evidence/5-1"
python3 "$GP_STORY_5_1_EVIDENCE/measure-pg-evidence.py"
python3 "$GP_STORY_5_1_EVIDENCE/assemble-pg-evidence.py" --root . --measured-by main-session
python3 _grow/tools/validate_money_path_pg_profile.py --root . --check money-single-integer-type
```

Runtime gp-test: ponownie załaduj bazowy env (bez URL profilu PG):

```bash
set -a
. /home/robsz/prj/GP/infra/gp-test/.env.test
set +a
export DATABASE_URL="$GP_MERCUR_DATABASE_URL" GP_INSTANCE_ID=gp-test
pnpm -C GP/backend exec medusa db:migrate
GP_REFUND_BRIDGE_POPULATION_OUT="$GP_STORY_5_1_EVIDENCE/refund-no-bridge-population.json" pnpm -C GP/backend exec medusa exec ./packages/api/src/scripts/story-5-1-refund-bridge-population.ts
curl --fail --silent --show-error -H "Authorization: Bearer $GP_SMOKE_ADMIN_TOKEN" http://127.0.0.1:9002/admin/operator/refund-recovery
python3 _grow/tools/rls_hook_smoke_harness.py --module all --repo-root . --backend-root GP/backend --base-url http://127.0.0.1:9002 --backend-pid "$GP_SMOKE_BACKEND_PID" --server-log "$GP_SMOKE_SERVER_LOG" --story-file _bmad-output/releases/v1.17.0/implementation-artifacts/5-1-jeden-typ-kwotowy-i-zero-float.md --diff-base 9aa22445ac41d02471d30b6e4310ba043364c812 --json-out "$GP_STORY_5_1_EVIDENCE/smoke-live.json"
python3 _grow/tools/validate_db_connection_pool_allowlist.py --root .
```

Migracja 1779026000000 jest forward-only. Deterministyczna odmowa charge.refunded ma HTTP 200,
recovery_recorded=true, istniejący DLQ z market_id NULL i payload_ref, alarm pending,
zero mutacji uprawnień. Awaria trwałego zapisu daje 500. Replay Stripe TEST opisuje
[runbook-live.md](runbook-live.md); historyczne partial=422 zastępuje PO pkt 43.
Dwukrokowe zamknięcie nośnika przez 11.3 pozostaje DW-15-1008; odczyt ops działa.
Zmienne GP_SMOKE_* pochodzą z sesji głównej, nie są zapisywane w evidence. Zbudowany proces
musi zawierać migrację i nowy handler; uruchomienie procesu planuje sesja główna.
