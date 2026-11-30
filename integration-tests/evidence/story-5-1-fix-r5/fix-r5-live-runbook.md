# Runda fix 5 — polecenia dla niezależnego pomiaru sesji głównej

Status: **NEEDS-LIVE-RUN**. Lokalna kontrola mutanta z atrapą klienta outboxu
nie zastępuje ponownego profilu PG, populacji ani żądania na żywym procesie.
Poprzedni pomiar `live-2026-11-30-summary.json` pozostaje historycznym PARTIAL.
Sesja główna najpierw commituje poprawki super-repo i gitlink backendu oraz
udostępnia proces z tych samych rewizji: `changed_files()` porównuje commity,
nie WIP. Evidence musi wskazać te rewizje i zgodny z procesem hash źródeł.

Z katalogu worktree, po udostępnieniu przez sesję główną aktualnego gp-test:

```bash
set -e
set -a
. /home/robsz/prj/GP/infra/gp-test/.env.test
set +a
export GP_STORY_5_1_EVIDENCE="$PWD/_bmad-output/releases/v1.17.0/implementation-artifacts/evidence/5-1"
export GP_MERCUR_DATABASE_URL="$(python3 -c 'import os; from urllib.parse import urlsplit; u=urlsplit(os.environ["GP_MERCUR_DATABASE_URL"]); print(u._replace(path="/gp_mercur_pg_test").geturl())')"
export GP_CORE_DATABASE_URL="$(python3 -c 'import os; from urllib.parse import urlsplit; u=urlsplit(os.environ["GP_CORE_DATABASE_URL"]); print(u._replace(path="/gp_core_pg_test").geturl())')"
export DATABASE_URL="$GP_MERCUR_DATABASE_URL"
unset GP_INSTANCE_ID
python3 "$GP_STORY_5_1_EVIDENCE/measure-pg-evidence.py"
python3 "$GP_STORY_5_1_EVIDENCE/assemble-pg-evidence.py" --root . --measured-by main-session-r5
python3 _grow/tools/validate_money_path_pg_profile.py --root . --check money-single-integer-type
```

Kontrola KU-63.2: writer `appendContractEvents` wywołuje rzeczywisty builder
i `appendStateEventOnClient`, atrapa SQL mierzy zserializowane koperty zapisane
w `domain_event_outbox`. Produkt musi dać `[420,150]`, podmiana kwoty PI `[570,570]`.
`GP_INSTANCE_ID` domyślnie `gp-test` tylko w narzędziu dowodu, nie w produkcie.
Wrapper wymaga świeżej pary raportów i niezmienionych źródeł w całym przebiegu.
Nośnik PG AD-63 pozostaje `required` do tego pomiaru.

Smoke dla zadeklarowanych powierzchni 5.1; rzeczywiste wejścia `GP_SMOKE_*`
przygotowuje sesja główna zgodnie z uprzężą 2.3. W szczególności
`GP_SMOKE_ADMIN_GP_PATH` musi wskazywać istniejącą trasę GP mierzoną pod hookiem,
a `GP_SMOKE_SUBSCRIBER_TRIGGER_URL` wewnętrzny wyzwalacz `payment.captured`
z zakupu N=2 (dostawczy webhook nie zastępuje szyny).

```bash
set -e
set -a
. /home/robsz/prj/GP/infra/gp-test/.env.test
set +a
export DATABASE_URL="$GP_MERCUR_DATABASE_URL" GP_INSTANCE_ID=gp-test
export GP_STORY_5_1_EVIDENCE="$PWD/_bmad-output/releases/v1.17.0/implementation-artifacts/evidence/5-1"
python3 _grow/tools/rls_hook_smoke_harness.py \
  --module admin-gp,subscriber-bus,recovery-read-live,hook-install \
  --repo-root . --backend-root GP/backend --base-url http://127.0.0.1:9002 \
  --backend-pid "${GP_SMOKE_BACKEND_PID:?PID aktualnego gp-test}" \
  --server-log "${GP_SMOKE_SERVER_LOG:?log aktualnego gp-test}" \
  --admin-gp-path "${GP_SMOKE_ADMIN_GP_PATH:?istniejaca trasa GP pod hookiem}" \
  --story-file _bmad-output/releases/v1.17.0/implementation-artifacts/5-1-jeden-typ-kwotowy-i-zero-float.md \
  --diff-base 2412ab6e4ae0a945236f9aef22b94fa03a7662cd \
  --json-out "$GP_STORY_5_1_EVIDENCE/fix-r5-smoke-live.json"
GP_REFUND_BRIDGE_POPULATION_OUT="$GP_STORY_5_1_EVIDENCE/refund-no-bridge-population.json" \
  pnpm -C GP/backend exec medusa exec ./packages/api/src/scripts/story-5-1-refund-bridge-population.ts
stripe events resend "${GP_5_1_REFUND_EVENT_ID:?charge.refunded ze Stripe TEST}" \
  --webhook-endpoint "${GP_5_1_WEBHOOK_ENDPOINT_ID:?endpoint Stripe TEST kierujacy na gp-test}"
curl --silent --show-error --fail-with-body \
  --header "Authorization: Bearer ${GP_SMOKE_ADMIN_TOKEN:?token operatora gp-test}" \
  http://127.0.0.1:9002/admin/operator/refund-recovery \
  --output "$GP_STORY_5_1_EVIDENCE/fix-r5-operator-refund-recovery.json"
```

Baza `2412ab6e4ae0a945236f9aef22b94fa03a7662cd` jest pierwszym rodzicem
merge integrującego 5.1 (`aa7d1f2e67d94b6261f55aaef9973619254f9909`).
Odczyt diffu z obecnego HEAD wyprowadza `admin-gp`, `subscriber-bus`, `hook-install`;
wszystkie są zadeklarowane. Starsze wspólne bazy obejmują również inne stories.

Powierzchnie w schemacie uprzęży:

| Powierzchnia | Wejścia 5.1 |
|---|---|
| `admin-gp` | HTTP GP, w tym `/admin/operator/refund-recovery` (osobna sonda operatora w poprzednim runbooku) |
| `subscriber-bus` | `payment.captured` → `stripe-payment-audit`; wejścia webhook/refund wymagają dodatkowo podpisanego replay powyżej |
| `recovery-read-live` | odczyt recovery rynku z populacją i pustego, zgodnie z 8.1 |
| `hook-install` | aktualny hook RLS i podłączenie producentów przez `PG_CONNECTION` |

Nie ma w schemacie uprzęży osobnego modułu webhook/refund. Zadeklarowanie
`subscriber-bus` nie stanowi dowodu wykonania podpisanego webhooka.
Pełny refund bez mostu: 200 + recovery mostu i `GP_REFUND_VOUCHER_BRIDGE_MISSING`.
Refund częściowy lub bez linku GP: 200 po atomowym zapisie DLQ i alarmu
`GP_STRIPE_REFUND_OPS_RECOVERY`, bez emisji i mutacji uprawnień; awaria magazynu: 500.
Wyścig linku `payment_intent.succeeded` ma osobny kontrakt 503 + marker deferral.

Odmowa bez linku GP wymaga osobnego, świeżego zdarzenia Stripe TEST wskazanego
przez `GP_5_1_REFUSAL_EVENT_ID`. Pełny refund bez mostu kodu używa wcześniejszego
`GP_5_1_REFUND_EVENT_ID`; nie należy oczekiwać jego wiersza na liście odmów ingressu.
Sesja główna zapisuje trzy odczyty, a po każdym resend potwierdza zakończenie
dostawy w Stripe i zachowuje jej status HTTP/odpowiedź przed kolejnym odczytem:

```bash
set -e
export GP_5_1_REFUSAL_EVENT_ID="${GP_5_1_REFUSAL_EVENT_ID:?swieze charge.refunded bez linku GP}"
read_refusal_snapshot() {
  curl --silent --show-error --fail-with-body \
    --header "Authorization: Bearer ${GP_SMOKE_ADMIN_TOKEN:?token operatora}" \
    http://127.0.0.1:9002/admin/operator/refund-recovery \
    --output "$GP_STORY_5_1_EVIDENCE/fix-r5-refusal-$1.json"
}
read_refusal_snapshot before
stripe events resend "${GP_5_1_REFUSAL_EVENT_ID:?swieze charge.refunded bez linku GP}" \
  --webhook-endpoint "${GP_5_1_WEBHOOK_ENDPOINT_ID:?endpoint Stripe TEST na gp-test}" \
  > "$GP_STORY_5_1_EVIDENCE/fix-r5-refusal-delivery-first.json"
```

Po potwierdzonej pierwszej dostawie HTTP 200:

```bash
set -e
read_refusal_snapshot first
stripe events resend "$GP_5_1_REFUSAL_EVENT_ID" \
  --webhook-endpoint "$GP_5_1_WEBHOOK_ENDPOINT_ID" \
  > "$GP_STORY_5_1_EVIDENCE/fix-r5-refusal-delivery-second.json"
```

Po potwierdzonej drugiej dostawie HTTP 200:

```bash
set -e
read_refusal_snapshot second
python3 - <<'PY'
import json, os
from pathlib import Path
base = Path(os.environ['GP_STORY_5_1_EVIDENCE'])
event_id = os.environ['GP_5_1_REFUSAL_EVENT_ID']
def rows(stage):
    data = json.loads((base / ('fix-r5-refusal-' + stage + '.json')).read_text())
    return [r for r in data['refund_recovery'] if r['payload_ref'].get('stripe_event_id') == event_id]
assert rows('before') == [], 'fixture musi być świeża, bez wcześniejszego recovery'
first, second = rows('first'), rows('second')
assert len(first) == len(second) == 1, 'wymagany dokładnie jeden rekord badanego eventu'
assert first[0] == second[0], 'powtórka nie zmienia rekordu ani identyfikatora'
assert first[0]['reason'] == 'refund_link_unresolved'
assert first[0]['owner_id'] == 'ops-recovery' and first[0]['deadline']
assert type(first[0]['payload_ref']['amount_minor']) is int
assert first[0]['payload_ref']['currency']
print('PASS: świeży rekord odmowy i dedupe badanego zdarzenia')
PY
```

Odbiór live wymaga dodatkowo dowodów, nie samego rc polecenia:

- `stripe events resend` zleca dostawę. Sesja główna zapisuje z historii dostaw
  Stripe status HTTP i odpowiedź tej dostawy, powiązane z event ID. Sam wydruk
  CLI nie potwierdza HTTP 200. Pełny refund bez mostu i deterministyczna odmowa
  ingressu to różne rekordy recovery; endpoint operator/refund-recovery pokazuje
  tylko odmowy źródła stripe-refund-ingress.
- Dla odmowy bez linku GP sesja główna zapisuje stan operator/refund-recovery
  przed dostawą i po dwóch potwierdzonych dostawach tego samego event ID.
  W `refund_recovery[].payload_ref.stripe_event_id` musi być badany event;
  po pierwszej dostawie jeden DLQ i alarm, po drugiej te same identyfikatory
  i liczby wierszy. Zrzut pustej lub cudzej listy nie potwierdza odmowy.
  Alarm i jego powiązanie przez dedup_key/payload.context.dlq_entry_id mierzy
  niezależny profil PG; atrapa unit sprawdza przepływ parametrów, nie wykonanie SQL.
- `subscriber-bus` sprawdza wejście i hook. Dla zakupu N=2 trzeba osobno zapisać
  kwoty linii w uprawnieniach, snapshotach/kodach i zserializowanych kopertach
  outboxu z tymi samymi order/payment/entitlement IDs. Log markera nie jest tym
  pomiarem. Pozostaje NEEDS-LIVE-RUN do tych odczytów i kontroli KU-63.2.

Obserwacja spoza zakresu: joby alarmów/recovery na gp-test odmawiają
`markets_not_declared` (AD-21), właściciel **8.1**, nośnik **DW-15-1048**.
Pending w `alert_delivery` potwierdza zapis, a wysłanie wymaga dowodu 8.1.
Uprząż nie ma automatycznego mapowania katalogów webhook/workflow ani osobnego
modułu webhook. To zastana luka rejestru zakresu (2.3, DW-15-1068); jawna
deklaracja 5.1 i osobny podpisany replay pozostają wymagane.
