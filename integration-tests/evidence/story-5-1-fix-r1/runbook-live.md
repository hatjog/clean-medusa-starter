# Kontynuacja Dev 5.1 — pomiary do wykonania przez sesję główną

Status pomiarów PG/populacji/smoke: **NEEDS-LIVE-RUN**. Autor poprawek nie uruchamiał tych przebiegów,
nie restartował procesu gp-test ani nie zmieniał procesu na porcie 9002.

Z katalogu worktree, po przygotowaniu przez sesję główną zaktualizowanego gp-test:
```bash
set -a
. /home/robsz/prj/GP/infra/gp-test/.env.test
set +a
# Profil PG ma stack_role=pg_profile. Nie używaj gp_mercur_test (stack_role=live).
unset GP_INSTANCE_ID
export GP_MERCUR_DATABASE_URL="$(python3 -c 'import os; from urllib.parse import urlsplit; u=urlsplit(os.environ["GP_MERCUR_DATABASE_URL"]); print(u._replace(path="/gp_mercur_pg_test").geturl())')"
export GP_CORE_DATABASE_URL="$(python3 -c 'import os; from urllib.parse import urlsplit; u=urlsplit(os.environ["GP_CORE_DATABASE_URL"]); print(u._replace(path="/gp_core_pg_test").geturl())')"
export DATABASE_URL="$GP_MERCUR_DATABASE_URL"
export GP_STORY_5_1_EVIDENCE="$PWD/_bmad-output/releases/v1.17.0/implementation-artifacts/evidence/5-1"
# Wrapper zapisuje hash PRZED testami i sprawdza go PO testach; assembler go nie nadaje.
python3 "$GP_STORY_5_1_EVIDENCE/measure-pg-evidence.py"
# Pomiar populacji i smoke wymagają przygotowanego procesu live, osobno od profilu PG.
python3 "$GP_STORY_5_1_EVIDENCE/assemble-pg-evidence.py" --root . --measured-by main-session
python3 _grow/tools/validate_money_path_pg_profile.py --root . --check money-single-integer-type
```

Profil ma kontrolę bazy testowej. Dane testu są w tabelach tymczasowych z ROLLBACK;
produkcja workflow rozwiązuje uchwyt przez PG_CONNECTION. PG sprawdza N=2, NUMERIC-string,
kwoty wypływające do kopert/snapshotu/kodu, ułamek, JPY/KWD, savepoint drugiej błędnej linii,
recovery + termin/owner + trwały alarm oraz rollback przy awarii zapisu alarmu.
Mutant zmienia kwotę **wypływającą**, nie warunek. Lokalny mutant unit nie zastępuje pomiaru PG.

Pomiar populacji jest odczytem per rynek rosteru. Liczy brak kodu oraz wskazanie nieistniejącego
kodu, bez backfillu. Wynik MEASURED oznacza wykonany odczyt; obecny plik ma NEEDS-LIVE-RUN.

Smoke uprzężą 2.3 (sesja główna ustawia jej rzeczywiste wejścia w GP_SMOKE_*):
```bash
python3 _grow/tools/rls_hook_smoke_harness.py --module all --repo-root . --backend-root GP/backend --base-url http://127.0.0.1:9002 --backend-pid "$GP_SMOKE_BACKEND_PID" --server-log "$GP_SMOKE_SERVER_LOG" --story-file _bmad-output/releases/v1.17.0/implementation-artifacts/5-1-jeden-typ-kwotowy-i-zero-float.md --diff-base 9aa22445ac41d02471d30b6e4310ba043364c812 --json-out "$GP_STORY_5_1_EVIDENCE/smoke-live.json"
```

Uprząż subscriber-bus wymaga wewnętrznego wyzwolenia szyny; provider-webhook nie jest jego zamiennikiem.
Dodatkowo należy zmierzyć oba rzeczywiste wejścia pieniądza: payment.captured z zakupu N=2 oraz
podpisany charge.refunded dla uprawnienia bez mostu. Endpoint refund to istniejący
POST /webhooks/stripe/payment-intent. Natywny provider Medusy nie obsługuje charge.refunded.
Po przygotowaniu zdarzenia na koncie Stripe TEST i endpointu kierującego na ten gp-test:
```bash
stripe events resend "${GP_5_1_REFUND_EVENT_ID:?id zdarzenia charge.refunded w Stripe TEST}" --webhook-endpoint "${GP_5_1_WEBHOOK_ENDPOINT_ID:?id endpointu Stripe TEST}"
```

Oczekiwany dowód HTTP: 200, recovery_count >= 1, mor_policy_dlq_entry źródła
stripe-payment-audit-refund-bridge z ownerem ops-recovery i terminem 24h, alert_delivery
GP_REFUND_VOUCHER_BRIDGE_MISSING. Powtórka nie mnoży wierszy. Awaria magazynu = 500.
Częściowy zwrot nadal daje 422 partial_refund_unsupported — otwarty defekt R-2/R-8, DW-15-868;
nie uznawać go za zgodny z AC4. Zwroty deterministycznie odrzucane wymagają recovery i ACK 200. Przy starcie nowego backendu należy **unset GP_RLS_HOOK_OBSERVATION_MODE**;
wartość "0" jest niepusta i oznacza żądanie observation. Tryb built: cwd .medusa/server.


Pomiar populacji na żywym gp-test (sesja główna, niezależnie od powyższego profilu PG):
```bash
set -a
. /home/robsz/prj/GP/infra/gp-test/.env.test
set +a
export DATABASE_URL="$GP_MERCUR_DATABASE_URL" GP_INSTANCE_ID=gp-test
GP_REFUND_BRIDGE_POPULATION_OUT="$GP_STORY_5_1_EVIDENCE/refund-no-bridge-population.json" pnpm -C GP/backend exec medusa exec ./packages/api/src/scripts/story-5-1-refund-bridge-population.ts
```
