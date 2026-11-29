# Story 4.3 r3 — refund na gp-test (NEEDS-LIVE-RUN)

Wykonuje sesja główna po integracji. Ta runda nie uruchamiała tego polecenia,
nie restartowała serwera i nie modyfikowała danych żywego stacka.

Produkcja: `POST /admin/payments/:id/refund` → `refundPaymentWorkflow` Medusy
→ Stripe test mode → natywne `payment.refunded` → subscriber
`stripe-payment-audit` → `revokeEntitlementsOnRefund` + `appendContractEvents`
w jednej transakcji. Fabryka `createRefundEntitlementOperationFromScope`
jest zachowanym adapterem do konsolidacji 4.4, bez produkcyjnego wywołującego.
Nie dopinaj jej jako drugiego konsumenta tego samego refundu.

Warunek populacji: **rzeczywisty checkout** vouchera bonbeauty, płatność Stripe
w trybie testowym przechwycona, uprawnienie ACTIVE i most
`policy_snapshot.voucher_code` do kodu `idle`. Użyj nowego zamówienia smoke.
Nie twórz fikcyjnych wierszy order/payment SQL-em. Ustaw identyfikatory tego
checkoutu: `GP_SMOKE_ORDER_ID`, `GP_SMOKE_PAYMENT_ID`, `GP_SMOKE_PI_ID`,
`GP_SMOKE_ENTITLEMENT_ID`, `GP_SMOKE_ADMIN_TOKEN` i klucz testowy odpowiadający
rynkowi jako `GP_SMOKE_STRIPE_TEST_KEY`. Sekretów nie zapisuj do evidence.
Backend gp-test na 9002 ma mieć zainstalowany hook i konfigurację Stripe test.

Poniżej pełny refund pozostałej kwoty przez oficjalne API Medusy. Kontrakt
endpointu dopuszcza pełny refund bez `amount`. Preflight **przed POST** sprawdza
Stripe `livemode=false`, status przechwycenia, cały most
płatność/PI/zamówienie/uprawnienie/kod, rynek, ACTIVE/idle i brak wcześniejszego
refundu. Skrypt tylko czyta Stripe i PG; refund wywołuje wyłącznie curl.

```bash
# Z roota checkoutu sesji głównej; bez set -x.
set -euo pipefail
set -a
. /home/robsz/prj/GP/infra/gp-test/.env.test
set +a
export DATABASE_URL=$GP_MERCUR_DATABASE_URL GP_INSTANCE_ID=gp-test
: "${GP_SMOKE_ORDER_ID:?rzeczywiste zamowienie smoke}"
: "${GP_SMOKE_PAYMENT_ID:?platnosc tego zamowienia}"
: "${GP_SMOKE_PI_ID:?Stripe PI tej platnosci}"
: "${GP_SMOKE_ENTITLEMENT_ID:?uprawnienie tego zamowienia}"
: "${GP_SMOKE_ADMIN_TOKEN:?token operatora smoke}"
: "${GP_SMOKE_STRIPE_TEST_KEY:?testowy klucz rynku}"
export GP_SMOKE_ORDER_ID GP_SMOKE_PAYMENT_ID GP_SMOKE_PI_ID GP_SMOKE_ENTITLEMENT_ID
export GP_SMOKE_STRIPE_TEST_KEY
export GP_REFUND_EVIDENCE="$PWD/_bmad-output/releases/v1.17.0/implementation-artifacts/evidence/4-3/r3/live-refund"
mkdir -p "$GP_REFUND_EVIDENCE"
(cd GP/backend && node integration-tests/evidence/story-4-3-r3/live-refund-proof.cjs preflight)

GP_REFUND_RESPONSE=$(mktemp /tmp/gp43-refund-response.XXXXXX)
trap 'rm -f "$GP_REFUND_RESPONSE"' EXIT
# Wywołaj tuż po ticku relay, aby snapshot pending zdążył przed następną minutą.
curl --silent --show-error --fail-with-body \
  --request POST "http://localhost:9002/admin/payments/$GP_SMOKE_PAYMENT_ID/refund" \
  --header "Authorization: Bearer $GP_SMOKE_ADMIN_TOKEN" \
  --header 'x-gp-market-id: bonbeauty' --header 'Content-Type: application/json' \
  --data '{}' --output "$GP_REFUND_RESPONSE" \
  --write-out '%{http_code}\n' > "$GP_REFUND_EVIDENCE/http-status.txt"
(cd GP/backend && node integration-tests/evidence/story-4-3-r3/live-refund-proof.cjs snapshot)
(cd GP/backend && node integration-tests/evidence/story-4-3-r3/live-refund-proof.cjs delivered)
```

`snapshot` czeka do 30 sekund na subscriber. Każdy odczyt wykonuje w spójnej
transakcji REPEATABLE READ, wiąże audit z `causation_id` konkretnej koperty
i usuwa kod realizacji z evidence. Stan, kod, dedup i outbox pending mają mieć
to samo `xmin`. Kwota koperty musi odpowiadać rekordowi refund i pełnej kwocie
przechwyconej w Stripe; identyfikatory płatności/PI/zamówienia i waluta muszą się zgadzać.
`delivered` czeka do 90 sekund na ten sam `outbox_id` i wymaga
`delivery_state=delivered` oraz `delivered_at`; błąd/timeout kończy skrypt rc=1.
Po timeout powtarzaj sam odczyt `delivered`, bez nowego wywołania refundu.

Zachowaj `preflight.json`, `http-status.txt`, `snapshot.json` i
`relay-delivered.json`. Uzupełnij wycinkiem logu serwera z czasu przebiegu;
log jest kontekstem pracy relay, sam nie dowodzi dostarczenia tej koperty.
Zastany dowód expire/redeem/relay pozostaje w `evidence/4-3/live-2026-11-29-*`.
Jeśli pending już zniknął, nie nazywaj porównania xmin pomiarem transakcji:
skrypt zapisze `pending/xmin NOT_MEASURED`. Deterministyczny dowód PG tej
rundy (`pg-final.json`, test R3/R-2) porównuje wszystkie cztery xmin.

Kontrole ujemne bez rzeczywistego ponownego zwrotu u PSP: profil PG sprawdza
rollback po odmowie INSERT outboxu oraz replay tego samego event_id. Nie wysyłaj
drugiego refundu do Stripe jako substytutu replayu webhooka.
