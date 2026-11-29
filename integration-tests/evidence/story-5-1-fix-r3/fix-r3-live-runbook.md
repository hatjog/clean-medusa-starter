# Story 5.1 r3 — NEEDS-LIVE-RUN sesji głównej

Nie wykonano migracji runtime, profilu PG, replay Stripe TEST, pomiaru populacji ani
smoke pod procesem 9002. Zmianę kodu zweryfikowano testami unit i walidatorami.
Autor nie zastępuje pomiaru niezależnego NFR-1. AD-63 pozostają required.

Z katalogu głównego worktree, izolowane schematy w bazie *_test (profil testuje także
nowy CHECK migracji 1779028000000 i jego mutanty; nie uruchamia backendu HTTP):

```bash
set -a
. /home/robsz/prj/GP/infra/gp-test/.env.test
set +a
export GP_INSTANCE_ID=gp-test
export GP_STORY_5_1_EVIDENCE="$PWD/_bmad-output/releases/v1.17.0/implementation-artifacts/evidence/5-1"
export DATABASE_URL="$(python3 -c 'import os; from urllib.parse import urlsplit; u=urlsplit(os.environ["GP_MERCUR_DATABASE_URL"]); print(u._replace(path="/gp_mercur_pg_test").geturl())')"
pnpm -C GP/backend run test:integration:story-5-1-money-single-integer-type-pg --json --outputFile="$GP_STORY_5_1_EVIDENCE/fix-r3-pg.json"
```

Niezależny profil AD-63 z aktualnym digestem źródeł:

```bash
unset GP_INSTANCE_ID
export GP_MERCUR_DATABASE_URL="$(python3 -c 'import os; from urllib.parse import urlsplit; u=urlsplit(os.environ["GP_MERCUR_DATABASE_URL"]); print(u._replace(path="/gp_mercur_pg_test").geturl())')"
export GP_CORE_DATABASE_URL="$(python3 -c 'import os; from urllib.parse import urlsplit; u=urlsplit(os.environ["GP_CORE_DATABASE_URL"]); print(u._replace(path="/gp_core_pg_test").geturl())')"
export DATABASE_URL="$GP_MERCUR_DATABASE_URL"
python3 "$GP_STORY_5_1_EVIDENCE/measure-pg-evidence.py"
python3 "$GP_STORY_5_1_EVIDENCE/assemble-pg-evidence.py" --root . --measured-by main-session
python3 _grow/tools/validate_money_path_pg_profile.py --root . --check money-single-integer-type
```

Na runtime gp-test, po przywróceniu bazowego env; poniższe wykonuje sesja główna.
Nie restartować i nie zabijać działającego procesu na 9002. Jeżeli proces ma starszy
kod, sesja główna ustala wdrożenie przed pomiarem; wynik ze starego kodu nie zamyka rundy.

```bash
set -a
. /home/robsz/prj/GP/infra/gp-test/.env.test
set +a
export DATABASE_URL="$GP_MERCUR_DATABASE_URL" GP_INSTANCE_ID=gp-test
pnpm -C GP/backend exec medusa db:migrate
GP_REFUND_BRIDGE_POPULATION_OUT="$GP_STORY_5_1_EVIDENCE/refund-no-bridge-population.json" pnpm -C GP/backend exec medusa exec ./packages/api/src/scripts/story-5-1-refund-bridge-population.ts
curl --fail --silent --show-error -H "Authorization: Bearer $GP_SMOKE_ADMIN_TOKEN" http://127.0.0.1:9002/admin/operator/refund-recovery
python3 _grow/tools/rls_hook_smoke_harness.py --module all --repo-root . --backend-root GP/backend --base-url http://127.0.0.1:9002 --backend-pid "$GP_SMOKE_BACKEND_PID" --server-log "$GP_SMOKE_SERVER_LOG" --story-file _bmad-output/releases/v1.17.0/implementation-artifacts/5-1-jeden-typ-kwotowy-i-zero-float.md --diff-base 93babbec3ee703537168de415c293a92128c12af --json-out "$GP_STORY_5_1_EVIDENCE/fix-r3-smoke-live.json"
```

Replay istniejącego zdarzenia w Stripe TEST (zmienne wskazują testowe zdarzenie i
zarejestrowany endpoint sesji głównej):

```bash
stripe events resend "$GP_STRIPE_REFUND_EVENT_ID" --webhook-endpoint "$GP_STRIPE_WEBHOOK_ENDPOINT_ID"
```

Oczekiwane: podpisany charge.refunded bez PI → HTTP 200 dopiero po trwałym DLQ
z subject_id=charge.id, payment_intent_id=null, charge_id/kwotą/walutą i jednym alarmie.
Dla trwałej odmowy workflow najpierw rollback audytu i skutków, potem zapis recovery
z workflow_refusal (entitlement_id/order_id/state). Błąd zapisu lub przejściowy błąd
workflow → HTTP 500. Powtórka zdarzenia deduplikuje recovery/alarm.

Jeżeli pomiar wymaga fragmentu populacji SM-1, zapisuje wyłącznie własną klasę
w evidence/populacje/sm-1-powierzchnie.d/<klasa>.json zgodną z
gp.sm1.population-fragment/1; składa przez
`python3 _grow/tools/rls_hook_smoke_harness.py --assemble-population`.
Ta runda nie zmieniła żadnego fragmentu populacji.
