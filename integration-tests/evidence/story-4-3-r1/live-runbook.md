# Story 4.3 runda 1 — NEEDS-LIVE-RUN (sesja główna)

Runda fix nie zmienia procesu na 9002. Poniższe polecenia wykonuje sesja główna
z checkoutu zawierającego zintegrowany backend tej rundy. Wymagany osobny przebieg
na zbudowanym backendzie, z zainstalowanym hookiem, poza observation mode.

```bash
set -a
. /home/robsz/prj/GP/infra/gp-test/.env.test
set +a
export DATABASE_URL="$GP_MERCUR_DATABASE_URL"
export GP_INSTANCE_ID=gp-test GP_ADMIN_CORE_MARKET_CONTEXT_ENABLED=1
export MEDUSA_WORKER_MODE=shared GP_SMOKE_JOB_TRIGGERS=1
export GP_CONFIG_ROOT=/home/robsz/prj/GP/GP/config
unset GP_RLS_HOOK_OBSERVATION_MODE
(cd GP/backend && pnpm run build)
(cd GP/backend/.medusa/server && node ../../node_modules/@medusajs/cli/cli.js db:migrate --skip-scripts --execute-safe-links)
```

Nowy proces z tego buildu sesja główna uruchamia z `GP/backend/.medusa/server`
poleceniem `node ../../node_modules/@medusajs/cli/cli.js start --port 9002`.
Migracja `1779024000000` musi być zastosowana przed przełączeniem ruchu na kod
korzystający z `append_seq`. Nie wolno uruchamiać tego kodu na schemacie sprzed migracji.

Po przygotowaniu przez sesję główną niepustej populacji przeterminowanych voucherów
i aktywnego uprawnienia do auto-redeem, z roota checkoutu:

```bash
: "${GP_SMOKE_ADMIN_TOKEN:?token operatora gp-test}"
: "${GP_SMOKE_BACKEND_PID:?PID zbudowanego backendu na 9002}"
: "${GP_SMOKE_SERVER_LOG:?log tego samego procesu}"
: "${GP_SMOKE_AUTO_REDEEM_ENTITLEMENT_ID:?aktywny voucher fixture bonbeauty}"
python3 _grow/tools/rls_hook_smoke_harness.py \
  --check job-tick-sweeper-nonempty \
  --base-url http://localhost:9002 \
  --backend-pid "$GP_SMOKE_BACKEND_PID" \
  --server-log "$GP_SMOKE_SERVER_LOG" \
  --admin-token "$GP_SMOKE_ADMIN_TOKEN" \
  --db-url "$DATABASE_URL" \
  --market-id bonbeauty \
  --sweeper-tick-url http://localhost:9002/admin/operator/smoke/jobs/entitlement-expiry-sweeper/tick \
  --auto-redeem-trigger-url http://localhost:9002/admin/operator/smoke/events/booking-appointment-confirmed \
  --auto-redeem-entitlement-id "$GP_SMOKE_AUTO_REDEEM_ENTITLEMENT_ID" \
  --auto-redeem-market-id bonbeauty \
  --json-out _bmad-output/releases/v1.17.0/implementation-artifacts/evidence/4-3/r1/live-producers.json
```

Stan outboxu dla uprawnienia auto-redeem, po powyższej operacji i przed tickiem relay:

```bash
psql "$DATABASE_URL" -X -v ON_ERROR_STOP=1 \
  -v entitlement_id="$GP_SMOKE_AUTO_REDEEM_ENTITLEMENT_ID" << 'SQL'
SELECT event_type, instance_id, market_id, append_seq, occurred_at, delivery_state
FROM domain_event_outbox
WHERE instance_id='gp-test' AND entitlement_id=:'entitlement_id'
ORDER BY occurred_at, append_seq;
SQL
```

Oczekiwane trzy koperty auto-redeem: dwie tranzycje i `entitlement_redeemed.v1`,
z kolejnością tranzycji ACTIVE → REDEMPTION_REQUESTED → REDEEMED_FULL.
Cron relay może już oznaczyć je jako delivered; dowodem jest ich trwała obecność.
Następnie sesja główna wykonuje procedurę relay z4.2:

```bash
: "${GP_SMOKE_PUBLISHABLE_KEY:?klucz publishable rynku smoke}"
export GP_SMOKE_ADMIN_TOKEN GP_SMOKE_PUBLISHABLE_KEY GP_SMOKE_BACKEND_PID GP_SMOKE_SERVER_LOG
export GP_SMOKE_MARKET_ID=bonbeauty GP_SMOKE_BASE_URL=http://localhost:9002
python3 _bmad-output/releases/v1.17.0/implementation-artifacts/evidence/4-2/live-r4-relay-smoke.py
```

Ta ostatnia procedura mierzy pending→delivered oraz alarm `GP_OUTBOX_RELAY_FAILED`;
sam pomiar sweepera nie jest dowodem przekaźnika. Tokenów i URI z hasłem nie zapisujemy
w evidence. Sesja główna dołącza wyniki do super-repo. Dotychczasowy pomiar lokalny
tej rundy: realny producent pod hookiem na `gp_mercur_pg_test`, 20/20 PASS, opisany
w `pg-summary.json`; nie jest deklaracją powyższego przebiegu żywego.
