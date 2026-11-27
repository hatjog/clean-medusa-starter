/**
 * stripe-payment-intent-transport.ts — Story 5.1 AC4 (v1.14.0) — warstwa
 * TRANSPORTOWA idempotencji webhooka Path Y + dostęp do PG dla route'u.
 *
 * ── Dwie ortogonalne warstwy idempotencji (nie mylić ich) ───────────────────
 *  1. TRANSPORT — `webhook_event_processed (event_id, provider)`: „ten pakiet od
 *     Stripe'a już przyjęliśmy". Klucz to `event.id` (`evt_…`). Chroni przed
 *     powtórną EMISJĄ przy `stripe events resend` / multi-replice forwardera.
 *  2. ISSUANCE — `event_processed (external_id, event_type)` w rdzeniu
 *     `live-issue-from-payment-intent.ts`: „ten PaymentIntent już wystawił
 *     entitlementy". Klucz to `payment_intent_id:order_id` (ADR-166). Chroni
 *     przed drugim voucherem per zamówienie nawet wtedy, gdy Stripe przyśle
 *     DWA różne `evt_…` dla tego samego PI.
 *
 * Obie są potrzebne i żadna nie zastępuje drugiej: warstwa 1 nie wie nic
 * o entitlementach, warstwa 2 nie wie nic o dostawach. Po tej zmianie ponowna
 * dostawa TEGO SAMEGO zdarzenia zatrzymuje się już na warstwie 1 (bez emisji),
 * a inne zdarzenie tego samego PI — na warstwie 2 (bez drugiego vouchera).
 *
 * ── `provider` celowo różny od natywnego hooka ──────────────────────────────
 * `workflows/payment/stripe-payment-audit.ts` pisze wiersze z `provider = 'stripe'`
 * i KASUJE je w kompensacji (`DELETE … WHERE provider = 'stripe'`). Path Y ma
 * własną wartość, żeby kompensacja jednej ścieżki nigdy nie zdjęła rezerwacji
 * drugiej. To dwie różne ścieżki dostawy, nie dwa zapisy tej samej.
 */
import { ContainerRegistrationKeys } from "@medusajs/framework/utils"

import { toKnexPositionalSql } from "../knex-positional-sql"
import { marketContextStorage, type MarketContext } from "../market-context"
import { GP_INSTANCE_SESSION_VAR, GP_MARKET_SESSION_VAR } from "../rls-pool-hook"
import type { PaymentLinkQueryClient } from "./stripe-payment-intent-link"

/** Wartość `webhook_event_processed.provider` dla cienkiego webhooka Path Y. */
export const STRIPE_PATH_Y_WEBHOOK_PROVIDER = "stripe_payment_intent_webhook"

export const RESERVE_WEBHOOK_DELIVERY_SQL = `
  INSERT INTO webhook_event_processed
    (event_id, provider, market_id, envelope, received_at)
  VALUES ($1, $2, $3, $4::jsonb, NOW())
  ON CONFLICT (event_id, provider) DO NOTHING
`

export const RELEASE_WEBHOOK_DELIVERY_SQL = `
  DELETE FROM webhook_event_processed
   WHERE event_id = $1
     AND provider = $2
`

/**
 * Rezerwuje dostawę zdarzenia. `true` = rezerwacja nasza (wołający emituje),
 * `false` = zdarzenie już przyjęte wcześniej ⇒ NIE emituj ponownie.
 */
export async function reserveWebhookDelivery(
  client: PaymentLinkQueryClient,
  input: { event_id: string; market_id: string | null; envelope: unknown }
): Promise<boolean> {
  const result = await client.query(RESERVE_WEBHOOK_DELIVERY_SQL, [
    input.event_id,
    STRIPE_PATH_Y_WEBHOOK_PROVIDER,
    input.market_id,
    JSON.stringify(input.envelope),
  ])
  return (result.rowCount ?? 0) === 1
}

/** Sufiks klucza śladu deferral — patrz `persistDeferredIssuanceMarker`. */
export const DEFERRED_ISSUANCE_EVENT_SUFFIX = "#deferred-issuance"

/** Powód deferral, którego szuka `on-order-placed-stripe-retry`. */
export const DEFERRED_ISSUANCE_REASON = "webhook_before_order"

/**
 * Zostawia ślad, po którym `subscribers/on-order-placed-stripe-retry.ts` odzyska
 * wystawienie, gdy `payment_intent.succeeded` wyprzedził `completeCart`.
 *
 * ── Po co, skoro route i tak zwraca 503 ────────────────────────────────────
 * `503` jest kontraktem z retry Stripe'a i ZOSTAJE. Ale retry przychodzi tylko
 * do skonfigurowanego endpointu — forwarder `stripe listen` (stack deweloperski,
 * także sesja bramkowa Epiku 6) NIE ponawia. Zmierzone 2026-08-10: klient
 * zapłacił kartą, `pi_3U2vWG…` pojawił się w logu DOKŁADNIE RAZ, uprawnienie
 * nie powstało, `voucher_delivery_dispatch` pusty. Przegrany wyścig był
 * nieodwracalny. Ślad czyni go odwracalnym, nie zmieniając odpowiedzi.
 *
 * ── Dlaczego WŁASNY `event_id`, a nie ten od Stripe'a ──────────────────────
 * Klucz tabeli to `(event_id, provider)`, a `reserveWebhookDelivery` wstawia
 * `ON CONFLICT DO NOTHING` i czyta wynik jako „czy rezerwacja jest nasza".
 * Gdyby ślad zajął ten sam klucz, PÓŹNIEJSZE ponowienie Stripe'a dostałoby
 * `false` = „już przyjęte", route pominąłby emisję i voucher nie powstałby
 * nigdy — naprawa zamieniłaby się w swoje przeciwieństwo. Sufiks trzyma ślad
 * i rezerwację w rozłącznych kluczach.
 *
 * ── Kształt koperty jest kontraktem KONSUMENTA ─────────────────────────────
 * `scope` jako STRING `payment_intent:<pi>` oraz `event_type: 'payment.captured'`
 * to dokładnie to, po czym łączy zapytanie odzysku (JOIN po
 * `envelope->>'scope' = 'payment_intent:' || payment.data->>'id'`). Koperty
 * Path Y noszą `scope` jako OBIEKT, więc ślad ma własny kształt — celowo.
 * Wartość `provider` zostaje nasza (`STRIPE_PATH_Y_WEBHOOK_PROVIDER`), bo
 * kompensacja ścieżki natywnej kasuje po `provider = 'stripe'` i nie wolno jej
 * dosięgnąć naszych wierszy (patrz nagłówek pliku).
 *
 * ── RZUCA. Gwarancję „cicho" realizuje WOŁAJĄCY ────────────────────────────
 * Ta funkcja NIE ma `try/catch`: `client.query` propaguje błąd bazy, a guard
 * kolizji kluczy (niżej) rzuca celowo. Wymaganie „porażka śladu nie zmienia
 * klasy odrzucenia" jest kontraktem TRASY, nie tej funkcji — route opakowuje
 * wywołanie i loguje `warn`, zachowując `503`. Docblock deklarował wcześniej
 * „nigdy nie rzuca", czego kod nie realizował; czytający miał więc gwarancję,
 * której nie było, i mógł wołać tę funkcję bez opakowania.
 *
 * KAŻDY nowy wołający MUSI ją opakować albo świadomie przyjąć wyjątek.
 */
export async function persistDeferredIssuanceMarker(
  client: PaymentLinkQueryClient,
  input: {
    event_id: string
    payment_intent_id: string
    market_id: string | null
    psp_occurred_at: string
  }
): Promise<boolean> {
  // Rozłączność przestrzeni kluczy (ślad vs rezerwacja) była do tej pory samą
  // KONWENCJĄ. Gdyby `event_id` już niósł sufiks, ślad wylądowałby pod kluczem
  // rezerwacji: `reserveWebhookDelivery` dostałby później `false` = „już
  // przyjęte", route pominąłby emisję i voucher nie powstałby NIGDY. Naprawa
  // zamieniłaby się w ciszę, więc kolizja musi być głośna.
  if (input.event_id.endsWith(DEFERRED_ISSUANCE_EVENT_SUFFIX)) {
    throw new Error(
      `[deferred-issuance-marker] event_id "${input.event_id}" juz konczy sie ` +
        `sufiksem "${DEFERRED_ISSUANCE_EVENT_SUFFIX}" — przestrzenie kluczy sladu ` +
        "i rezerwacji dostawy musza byc ROZLACZNE, inaczej slad zajmuje klucz " +
        "rezerwacji i wycisza emisje na zawsze"
    )
  }

  const envelope = {
    scope: `payment_intent:${input.payment_intent_id}`,
    event_type: "payment.captured",
    entitlement_issue_deferred_reason: DEFERRED_ISSUANCE_REASON,
    deferred_by: "path-y-webhook-link-race",
    payment_intent_id: input.payment_intent_id,
    psp_occurred_at: input.psp_occurred_at,
  }

  const result = await client.query(RESERVE_WEBHOOK_DELIVERY_SQL, [
    `${input.event_id}${DEFERRED_ISSUANCE_EVENT_SUFFIX}`,
    STRIPE_PATH_Y_WEBHOOK_PROVIDER,
    input.market_id,
    JSON.stringify(envelope),
  ])

  return (result.rowCount ?? 0) === 1
}

/**
 * Zwalnia rezerwację, gdy emisja NIE doszła do skutku.
 *
 * Bez tego nieudany `emit` zostawiałby wiersz, który na zawsze wyciszałby
 * ponowienia Stripe'a dla TEGO zdarzenia — opłacony zakup zostałby bez vouchera,
 * a licznik transportu pokazywałby „przyjęte". Kompensacja jest tu warunkiem
 * poprawności, nie sprzątaniem.
 */
export async function releaseWebhookDelivery(
  client: PaymentLinkQueryClient,
  eventId: string
): Promise<void> {
  await client.query(RELEASE_WEBHOOK_DELIVERY_SQL, [
    eventId,
    STRIPE_PATH_Y_WEBHOOK_PROVIDER,
  ])
}

/**
 * Story 3.4 (FR-10, AD-33, DW-15-201): klucz w kopercie rezerwacji
 * `webhook_event_processed`, pod którym UTRWALANY jest stan rozliczenia jednostek
 * należnych dostawy. Rezerwacja transportu nie jest dowodem skutku — ten wpis
 * odróżnia w ZAPISIE (nie w logu) dostawę z nierozliczonymi jednostkami
 * (`state: 'unsettled'`) od dostawy, której skutek jest kompletny. Pisze go route
 * (gałąź `reserved=false`) ORAZ konsument Path Y przy własnej porażce.
 */
export const OWED_UNIT_SETTLEMENT_ENVELOPE_KEY = "owed_unit_settlement" as const

/**
 * Story 3.4 (AC4): nazwa alarmu-bramki niezgodności rezerwacja transportu ↔
 * skutek biznesowy. Bramka = utrwalony stan w rezerwacji (+ nie-2xx na trasie);
 * log i alarm strukturalny są dodatkiem, nie nośnikiem.
 */
export const OWED_UNIT_RESERVATION_MISMATCH_ALARM =
  "owed_unit_reservation_mismatch" as const

/** Źródło stempla zapisanego przez konsumenta (odróżnialne od stempla route'u). */
export const OWED_UNIT_CONSUMER_FAILURE_SOURCE = "consumer_failure" as const

/**
 * Story 3.4 fix (checkpoint PO, AC1/AC4): stempel porażki KONSUMENTA Path Y.
 *
 * Pierwsza dostawa dostaje `200` zanim subscriber skonsumuje kopertę, a Stripe
 * po 200 nie ponawia — gałąź `reserved=false` route'u nie jest więc wyzwalaczem
 * na realnej ścieżce. Ten zapis biegnie w ścieżce porażki subscribera (każda
 * próba busa), poza wycofaną tx skutku: rezerwacja przestaje świadczyć „przyjęte”
 * — dostaje `state: 'unsettled'` i zbiór jednostek, których konsumpcja padła.
 * Scalanie z istniejącym kluczem (`||`) zachowuje pola stempla route'u; zbiór
 * jednostek jest sumą (DISTINCT), licznik prób rośnie — łącznie
 * (`consumer_failure_attempts`) i per jednostka (`consumer_unit_attempts`).
 * Licznik per jednostka jest numerem próby, którego bus Medusy subskrybentowi
 * nie przekazuje (`job.attemptsMade` zostaje w workerze `event-bus-redis`), więc
 * to on rozstrzyga, czy porażka jest ostateczna (runda fix 2, R-9/R-11, ADR-246
 * p.6). Brak wiersza (dostawa nie pochodzi z route'u) = `rowCount 0`, wołający
 * raportuje to jawnie.
 */
export const STAMP_CONSUMER_FAILURE_SQL = `
  UPDATE webhook_event_processed
     SET envelope = envelope || jsonb_build_object(
           '${OWED_UNIT_SETTLEMENT_ENVELOPE_KEY}',
           COALESCE(envelope->'${OWED_UNIT_SETTLEMENT_ENVELOPE_KEY}', '{}'::jsonb) || jsonb_build_object(
             'state', 'unsettled',
             'alarm', $3::text,
             'source', '${OWED_UNIT_CONSUMER_FAILURE_SOURCE}',
             'consumer_failed_units', COALESCE((
               SELECT jsonb_agg(DISTINCT u ORDER BY u)
                 FROM jsonb_array_elements_text(
                        COALESCE(envelope->'${OWED_UNIT_SETTLEMENT_ENVELOPE_KEY}'->'consumer_failed_units', '[]'::jsonb)
                        || jsonb_build_array($4::text)
                      ) AS failed(u)
             ), '[]'::jsonb),
             'consumer_failure_attempts',
             COALESCE((envelope->'${OWED_UNIT_SETTLEMENT_ENVELOPE_KEY}'->>'consumer_failure_attempts')::int, 0) + 1,
             'consumer_unit_attempts',
             COALESCE(envelope->'${OWED_UNIT_SETTLEMENT_ENVELOPE_KEY}'->'consumer_unit_attempts', '{}'::jsonb)
               || jsonb_build_object(
                    $4::text,
                    COALESCE((envelope->'${OWED_UNIT_SETTLEMENT_ENVELOPE_KEY}'->'consumer_unit_attempts'->>$4::text)::int, 0) + 1
                  ),
             'last_consumer_error', $5::text,
             'consumer_failed_at', NOW()
           )
         )
   WHERE event_id = $1
     AND provider = $2
  RETURNING (envelope->'${OWED_UNIT_SETTLEMENT_ENVELOPE_KEY}'->'consumer_unit_attempts'->>$4::text)::int AS unit_attempts
`

/**
 * Utrwala porażkę konsumenta Path Y w rezerwacji dostawy. `true` = wiersz
 * rezerwacji ostemplowany; `false` = brak wiersza tej dostawy. Błąd SQL jest
 * rzucany — wołający nazywa go w alarmie.
 */
export async function stampPathYConsumerFailure(
  client: PaymentLinkQueryClient,
  input: { event_id: string; owed_unit: string; error_name: string }
): Promise<{ stamped: boolean; unit_attempts: number | null }> {
  const result = await client.query<{ unit_attempts: number | string | null }>(STAMP_CONSUMER_FAILURE_SQL, [
    input.event_id,
    STRIPE_PATH_Y_WEBHOOK_PROVIDER,
    OWED_UNIT_RESERVATION_MISMATCH_ALARM,
    input.owed_unit,
    input.error_name,
  ])
  const stamped = (result.rowCount ?? 0) > 0
  const raw = result.rows?.[0]?.unit_attempts
  const attempts = raw === null || raw === undefined ? null : Number(raw)
  return { stamped, unit_attempts: stamped && Number.isFinite(attempts) ? attempts : null }
}

/**
 * Story 3.4 runda fix 2 (R-9, AC1/AC4): liczba prób busa dla koperty Path Y.
 * JEDEN nośnik — route emituje z `attempts` równym tej stałej, a konsument
 * porównuje z nią własny licznik prób per jednostka, by odróżnić porażkę
 * przejściową (WARN) od ostatecznej (CRITICAL).
 */
export const PATH_Y_CONSUMER_MAX_ATTEMPTS = 5 as const

/** Źródło rozliczenia stempla: udana konsumpcja Path Y. */
export const OWED_UNIT_RECOVERY_CONSUMER_SUCCESS = "consumer_success" as const
/** Źródło rozliczenia stempla: dostawa z pełną równością zbiorów (gałąź PASS route'u). */
export const OWED_UNIT_RECOVERY_DELIVERY_ACK = "delivery_ack" as const

/**
 * Story 3.4 runda fix 2 (R-9/R-11, ADR-246 p.6): zdjęcie stempla po rozliczeniu.
 *
 * Jednostki z `$3` (rozliczone, tablica JSON) znikają z `consumer_failed_units` i z
 * `missing_units` oraz z mapy prób per jednostka; gdy oba zbiory są puste, stan
 * przechodzi na `settled` z `consumer_recovered_at` i źródłem rozliczenia.
 * Ślad prób zostaje (`consumer_failure_attempts`, `last_consumer_error`,
 * `consumer_failed_at`, `repair_attempts`), a rozliczone jednostki są dopisywane
 * do `recovered_units` — zapis odróżnia samonaprawę od dostawy bez porażki.
 * Działa WYŁĄCZNIE na stemplu `unsettled` (brak stempla = `rowCount 0`, no-op).
 */
export const SETTLE_OWED_UNIT_STAMP_SQL = `
  UPDATE webhook_event_processed AS w
     SET envelope = w.envelope || jsonb_build_object(
           '${OWED_UNIT_SETTLEMENT_ENVELOPE_KEY}',
           (w.envelope->'${OWED_UNIT_SETTLEMENT_ENVELOPE_KEY}')
             || jsonb_build_object(
                  'consumer_failed_units', calc.failed,
                  'missing_units', calc.missing,
                  'consumer_unit_attempts',
                  COALESCE((SELECT jsonb_object_agg(a.key, a.value)
                              FROM jsonb_each(COALESCE(w.envelope->'${OWED_UNIT_SETTLEMENT_ENVELOPE_KEY}'->'consumer_unit_attempts', '{}'::jsonb)) AS a
                             WHERE NOT jsonb_exists($3::jsonb, a.key)), '{}'::jsonb),
                  'recovered_units', calc.recovered,
                  'state',
                  CASE WHEN jsonb_array_length(calc.failed) = 0 AND jsonb_array_length(calc.missing) = 0
                       THEN 'settled' ELSE 'unsettled' END
                )
             || CASE WHEN jsonb_array_length(calc.failed) = 0 AND jsonb_array_length(calc.missing) = 0
                     THEN jsonb_build_object('consumer_recovered_at', NOW(), 'recovered_by', $4::text)
                     ELSE '{}'::jsonb END
         )
    FROM (
      SELECT i.event_id, i.provider,
             COALESCE((SELECT jsonb_agg(u ORDER BY u)
                         FROM jsonb_array_elements_text(
                                COALESCE(i.envelope->'${OWED_UNIT_SETTLEMENT_ENVELOPE_KEY}'->'consumer_failed_units', '[]'::jsonb)
                              ) AS f(u)
                        WHERE NOT jsonb_exists($3::jsonb, u)), '[]'::jsonb) AS failed,
             COALESCE((SELECT jsonb_agg(u ORDER BY u)
                         FROM jsonb_array_elements_text(
                                COALESCE(i.envelope->'${OWED_UNIT_SETTLEMENT_ENVELOPE_KEY}'->'missing_units', '[]'::jsonb)
                              ) AS m(u)
                        WHERE NOT jsonb_exists($3::jsonb, u)), '[]'::jsonb) AS missing,
             COALESCE((SELECT jsonb_agg(DISTINCT u ORDER BY u)
                         FROM jsonb_array_elements_text(
                                COALESCE(i.envelope->'${OWED_UNIT_SETTLEMENT_ENVELOPE_KEY}'->'recovered_units', '[]'::jsonb)
                                || (SELECT COALESCE(jsonb_agg(x), '[]'::jsonb)
                                      FROM jsonb_array_elements_text(
                                             COALESCE(i.envelope->'${OWED_UNIT_SETTLEMENT_ENVELOPE_KEY}'->'consumer_failed_units', '[]'::jsonb)
                                             || COALESCE(i.envelope->'${OWED_UNIT_SETTLEMENT_ENVELOPE_KEY}'->'missing_units', '[]'::jsonb)
                                           ) AS c(x)
                                     WHERE jsonb_exists($3::jsonb, x))
                              ) AS r(u)), '[]'::jsonb) AS recovered
        FROM webhook_event_processed AS i
       WHERE i.event_id = $1 AND i.provider = $2
    ) AS calc
   WHERE w.event_id = calc.event_id
     AND w.provider = calc.provider
     AND w.envelope->'${OWED_UNIT_SETTLEMENT_ENVELOPE_KEY}'->>'state' = 'unsettled'
  RETURNING w.envelope->'${OWED_UNIT_SETTLEMENT_ENVELOPE_KEY}'->>'state' AS state
`

/**
 * Zdejmuje rozliczone jednostki ze stempla rezerwacji. `null` = stempla
 * `unsettled` nie było (no-op); inaczej stan po zapisie. Błąd SQL jest
 * rzucany — wołający nazywa go w logu ERROR (NFR-4).
 */
export async function settleOwedUnitStamp(
  client: PaymentLinkQueryClient,
  input: {
    event_id: string
    settled_units: ReadonlyArray<string>
    recovered_by: typeof OWED_UNIT_RECOVERY_CONSUMER_SUCCESS | typeof OWED_UNIT_RECOVERY_DELIVERY_ACK
  }
): Promise<"settled" | "unsettled" | null> {
  if (input.settled_units.length === 0) return null
  const result = await client.query<{ state: string }>(SETTLE_OWED_UNIT_STAMP_SQL, [
    input.event_id,
    STRIPE_PATH_Y_WEBHOOK_PROVIDER,
    // JSON, nie tablica: `createKnexQueryClient` rozwija tablicę w listę `?`.
    JSON.stringify(input.settled_units),
    input.recovered_by,
  ])
  const state = result.rows?.[0]?.state
  if ((result.rowCount ?? 0) === 0 || !state) return null
  return state === "settled" ? "settled" : "unsettled"
}

type PgPoolLike = { connect: () => Promise<PgClientLike> }
type PgClientLike = PaymentLinkQueryClient & { release?: () => void }
type KnexDriverLike = {
  acquireConnection?: () => Promise<PgClientLike>
  releaseConnection?: (connection: PgClientLike) => Promise<void> | void
}
type KnexLike = {
  raw: (
    sql: string,
    bindings?: ReadonlyArray<unknown>
  ) => Promise<{ rows?: unknown[]; rowCount?: number | null } | unknown[]>
  /** Sterownik Knexa — jedyna droga do połączenia ROZŁĄCZNEGO z uchwytem wołającego. */
  client?: KnexDriverLike
}

export type WebhookPgHandle = {
  client: PaymentLinkQueryClient
  release: () => void
}

/**
 * Klient PG dla route'u webhooka.
 *
 * Route pozostaje CIENKI w sensie ADR-118 — nie tworzy entitlementów, nie woła
 * service'ów domenowych, nie otwiera transakcji biznesowej. Sięga do bazy
 * wyłącznie po (a) powiązanie płatność→zamówienie i (b) rezerwację dostawy.
 * Bez tego nie da się zbudować koperty wymaganej przez kontrakt (zmierzone
 * 2026-07-28: 100 % realnych zakupów kończyło się 400).
 *
 * Zwraca `null`, gdy w kontenerze nie ma żadnego dostępu do PG — wołający
 * decyduje, czy to sytuacja do ponowienia (5xx), czy do pominięcia.
 *
 * Rozróżnienie dialektów (`__pg_pool__` = `$N`, `PG_CONNECTION` = Knex/`?`) jest
 * w repo zastane; konwersję trzyma `lib/knex-positional-sql.ts`.
 */
export async function resolveWebhookPgHandle(scope: {
  resolve: (key: string) => unknown
}): Promise<WebhookPgHandle | null> {
  // v1.17.0 Story 4.1 (AD-81): WYŁĄCZNIE PG_CONNECTION — bez `__pg_pool__`.
  // Wartość o kształcie puli pod TYM kluczem (dubler testowy) jest brana wprost.
  const handle = tryResolve<KnexLike & Partial<PgPoolLike>>(
    scope,
    ContainerRegistrationKeys.PG_CONNECTION
  )
  if (handle && typeof handle.connect === "function") {
    const client = await handle.connect()
    return { client, release: () => client.release?.() }
  }

  const knex = handle
  if (knex && typeof knex.raw === "function") {
    return { client: createKnexQueryClient(knex), release: () => {} }
  }

  return null
}

/**
 * Połączenie ROZŁĄCZNE z uchwytem wołającego — nośnik zapisu rejestru nieudanych
 * kompensacji (Story 3.5, ogniwo 1 łańcucha degradacji).
 *
 * Różnica wobec `resolveWebhookPgHandle` jest tu CAŁYM SENSEM funkcji i została
 * zmierzona, nie założona: `resolveWebhookPgHandle` przy braku `__pg_pool__`
 * schodzi na `createKnexQueryClient(knex)` — opakowanie TEJ SAMEJ instancji
 * Knexa, którą posługuje się wołający. Rejestr pisany takim „świeżym" klientem
 * padłby dokładnie razem z kompensacją, którą ma odnotować, a `origin: "fresh"`
 * raportowałby operatorowi rozróżnienie, którego nie dokonano.
 *
 * `__pg_pool__` NIE jest w tym repo nigdzie rejestrowany (ani przez kod, ani
 * przez framework — sprawdzone `git grep` po rejestracjach i po `node_modules`),
 * więc gałąź Knexa jest gałęzią PRODUKCYJNĄ, a nie awaryjną. Dlatego bierzemy
 * z niej połączenie tak, jak robi to `api/store/payment-collections/[id]/
 * payment-sessions/route.ts`: przez `knex.client.acquireConnection()`, które
 * zwraca surowe połączenie `pg` (dialekt `$N`, ten sam co
 * `RECORD_COMPENSATION_FAILURE_SQL`) — a nie przez `knex.raw` na wspólnej puli.
 *
 * `null` = rozłącznego połączenia NIE DA SIĘ wziąć. Wołający MUSI wtedy zejść
 * na uchwyt wołającego i nazwać to `origin: "caller"`; udawanie `fresh` byłoby
 * tą samą klasą ciszy, którą Story 3.5 zamyka.
 */
export async function acquireFreshPgConnection(scope: {
  resolve: (key: string) => unknown
}): Promise<WebhookPgHandle | null> {
  // v1.17.0 Story 4.1 (AD-81): WYŁĄCZNIE PG_CONNECTION — bez `__pg_pool__`.
  const handle = tryResolve<KnexLike & Partial<PgPoolLike>>(
    scope,
    ContainerRegistrationKeys.PG_CONNECTION
  )
  if (handle && typeof handle.connect === "function") {
    const client = await handle.connect()
    return { client, release: () => client.release?.() }
  }

  const knex = handle
  const driver = knex?.client
  if (
    driver &&
    typeof driver.acquireConnection === "function" &&
    typeof driver.releaseConnection === "function"
  ) {
    const connection = await driver.acquireConnection()
    return {
      client: connection,
      release: () => {
        void driver.releaseConnection?.(connection)
      },
    }
  }

  return null
}

/** Nazwany kod odmowy odczytu poziomu 2 bez ustawionego kontekstu RLS. */
export const RLS_CONTEXT_NOT_APPLIED = "rls_context_not_applied" as const

export class RlsScopedReadError extends Error {
  readonly code: string
  constructor(code: string, message: string) {
    super(message)
    this.name = "RlsScopedReadError"
    this.code = code
  }
}

/**
 * Odczyt pod kontekstem RLS (Story 3.1 C3-SEC-001).
 *
 * Hook RLS (`lib/rls-pool-hook.ts`) ustawia GUC rynku i instancji WYŁĄCZNIE przy
 * `acquireConnection`. Połączenie wzięte PRZED `marketContextStorage.run` nie
 * dostaje kontekstu — samo owinięcie zapytania w `run` nic nie zmienia. Dlatego
 * połączenie jest brane WEWNĄTRZ kontekstu, a przed zapytaniem sprawdzamy, że
 * sesja faktycznie niesie TEN rynek i TĘ instancję. Rozjazd (np. ścieżka bez
 * hooka) jest odmową fail-closed, nie odczytem bez filtra.
 */
export async function queryUnderMarketContext<T = Record<string, unknown>>(
  scope: { resolve: (key: string) => unknown },
  context: Required<Pick<MarketContext, "market_id" | "instance_id">>,
  sql: string,
  params: ReadonlyArray<unknown>
): Promise<{ rows: T[] }> {
  return marketContextStorage.run(
    { market_id: context.market_id, instance_id: context.instance_id },
    async () => {
      const connection = await acquireFreshPgConnection(scope)
      if (!connection) {
        throw new RlsScopedReadError(
          "pg_connection_unavailable",
          "brak rozłącznego połączenia PG dla odczytu pod kontekstem RLS"
        )
      }
      try {
        const guc = await connection.client.query<{ market_id: string | null; instance_id: string | null }>(
          `SELECT current_setting('${GP_MARKET_SESSION_VAR}', true) AS market_id, ` +
            `current_setting('${GP_INSTANCE_SESSION_VAR}', true) AS instance_id`,
          []
        )
        const applied = guc.rows[0]
        if (
          applied?.market_id !== context.market_id ||
          applied?.instance_id !== context.instance_id
        ) {
          throw new RlsScopedReadError(
            RLS_CONTEXT_NOT_APPLIED,
            "połączenie nie niesie kontekstu RLS żądanego rynku/instancji"
          )
        }
        const result = await connection.client.query<T>(sql, params)
        return { rows: result.rows }
      } finally {
        connection.release()
      }
    }
  )
}

export function createKnexQueryClient(db: KnexLike): PaymentLinkQueryClient {
  return {
    query: async <T = Record<string, unknown>>(
      text: string,
      values: ReadonlyArray<unknown> = []
    ) => {
      const { text: sql, bindings } = toKnexPositionalSql(text, values)
      const result = await db.raw(sql, bindings)
      if (Array.isArray(result)) {
        return { rows: result as T[], rowCount: result.length }
      }
      const rows = ((result as { rows?: unknown[] }).rows ?? []) as T[]
      return {
        rows,
        rowCount: (result as { rowCount?: number | null }).rowCount ?? rows.length,
      }
    },
  }
}

function tryResolve<T>(
  scope: { resolve: (key: string) => unknown },
  key: string
): T | null {
  try {
    return (scope.resolve(key) as T | undefined) ?? null
  } catch {
    return null
  }
}
