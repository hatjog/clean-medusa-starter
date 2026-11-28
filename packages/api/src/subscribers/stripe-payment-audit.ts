import type { SubscriberArgs, SubscriberConfig } from "@medusajs/framework"
import { ContainerRegistrationKeys } from "@medusajs/framework/utils"

import {
  STRIPE_PAYMENT_EVENTS,
  stripePaymentAuditWorkflow,
  type StripePaymentAuditPayload,
  type StripePaymentEventName,
} from "../workflows/payment/stripe-payment-audit"
import { failPaymentWorkflow } from "../workflows/payment/fail-payment"
import { extractStripeFailureDetails } from "../lib/payment/failure-classification"
import {
  isRuntimeInstanceIdentityError,
  RUNTIME_INSTANCE_UNCONFIGURED_ERROR_CODE,
} from "../lib/runtime-instance-identity"

import {
  isContainerRlsHookScoped,
  isOutsideRoster,
  resolveSystemMarketRoster,
  runInSingleMarketContext,
  runPerRosterMarket,
  SYSTEM_ROSTER_ROW_OUTSIDE_ROSTER_CODE,
} from "../lib/system-market-roster"

export const MISSING_FAILURE_METADATA_CODE = "support_required_missing_failure_metadata"

type LoggerLike = {
  info?: (message: string) => void
  warn?: (message: string) => void
  error?: (message: string) => void
}
type KnexLike = {
  raw: (sql: string, bindings?: ReadonlyArray<unknown>) => Promise<{ rows?: unknown[] }>
}

function resolveLogger(container: Record<string, unknown> | undefined): LoggerLike {
  const direct = container?.logger as LoggerLike | undefined
  if (direct) return direct
  const resolver = container?.resolve as ((key: string) => unknown) | undefined
  if (typeof resolver === "function") {
    try {
      return (resolver("logger") as LoggerLike | undefined) ?? console
    } catch {
      return console
    }
  }
  return console
}

export default async function stripePaymentAuditSubscriber({
  event,
  container,
}: SubscriberArgs<StripePaymentAuditPayload>): Promise<void> {
  const eventName = event.name as StripePaymentEventName | undefined
  const logger = resolveLogger(container as unknown as Record<string, unknown>)

  if (!eventName || !STRIPE_PAYMENT_EVENTS.includes(eventName)) {
    logger.warn?.(`[stripe-payment-audit] unsupported event ${eventName ?? "unknown"}`)
    return
  }

  // Story 3.5 (AD-53, FR-2 T0; tor pieniądza bez wyjątków): pod hookiem RLS
  // hydratacja i workflow biegną w kontekście rynku. Rynek w payloadzie =
  // jeden przebieg w jego kontekście. Bez rynku w payloadzie — rozstrzygnięcie
  // per rynek rosteru: workflow wykonuje WYŁĄCZNIE przebieg rynku wskazanego
  // przez hydratację; rynek spoza rosteru albo brak rynku = nazwany błąd
  // `GP_SYSTEM_ROW_OUTSIDE_ROSTER` i rzut dalej (zdarzenie do ponowienia).
  if (isContainerRlsHookScoped(container as never)) {
    const origin = { surface: "subscriber" as const, name: "stripe-payment-audit" }
    const errorLog = { error: (m: string) => logger.error?.(m) }
    const direct = readString((event.data as Record<string, unknown>)?.market_id)
    if (direct) {
      // Fix 3.5 (uwaga 1): rynek z payloadu jest sprawdzany wobec rosteru
      // instancji tak samo jak w ścieżce per roster — rynek spoza rosteru
      // jest nazwanym błędem, nie przebiegiem w jego kontekście.
      const roster = await resolveSystemMarketRoster(container as never, origin, errorLog)
      if (isOutsideRoster(direct, roster)) {
        logger.error?.(
          `[stripe-payment-audit] ${eventName} code=${SYSTEM_ROSTER_ROW_OUTSIDE_ROSTER_CODE} ` +
            `market_id=${direct} — rynek z payloadu poza rosterem instancji; zdarzenie do ponowienia`
        )
        throw new Error(`${SYSTEM_ROSTER_ROW_OUTSIDE_ROSTER_CODE}: stripe-payment-audit ${eventName}`)
      }
      await runInSingleMarketContext(direct, origin, errorLog, () => runAudit(eventName, direct))
      return
    }
    let handled = false
    const outcomes = await runPerRosterMarket(container as never, origin, errorLog, async (marketId) => {
      if (await runAudit(eventName, marketId)) handled = true
    })
    const failed = outcomes.find((o) => o.status === "failed")
    if (failed && failed.status === "failed") throw failed.error
    if (!handled) {
      logger.error?.(
        `[stripe-payment-audit] ${eventName} code=${SYSTEM_ROSTER_ROW_OUTSIDE_ROSTER_CODE} ` +
          `— rynek płatności poza rosterem instancji albo nieustalony; zdarzenie do ponowienia`
      )
      throw new Error(`${SYSTEM_ROSTER_ROW_OUTSIDE_ROSTER_CODE}: stripe-payment-audit ${eventName}`)
    }
    return
  }
  await runAudit(eventName, null)

  async function runAudit(eventName: StripePaymentEventName, onlyMarket: string | null): Promise<boolean> {
  try {
    const payload = await hydrateStripePaymentAuditPayload(
      eventName,
      event.data,
      container as unknown as { resolve: (key: string) => unknown },
      logger,
      // Fix 3.5 (uwaga 2): pod hookiem bez rynku w payloadzie komplet
      // identyfikatorów nie zwalnia z hydratacji — bez rynku zdarzenie nigdy
      // nie byłoby `handled` i wracałoby do ponowienia bez końca.
      { requireMarket: onlyMarket !== null }
    )
    if (onlyMarket !== null && readString((payload as Record<string, unknown>).market_id) !== onlyMarket) {
      return false
    }
    const { result } =
      eventName === "payment.failed"
        ? await failPaymentWorkflow(container).run({ input: payload })
        : await stripePaymentAuditWorkflow(container).run({
            input: { eventType: eventName, payload },
          })
    logger.info?.(
      `[stripe-payment-audit] ${eventName} event_id=${result.event_id} ` +
        `deduplicated=${result.deduplicated}`
    )
    return true
  } catch (err) {
    const error = err as Error
    // Story 11.2 (ADR-240, review R-5): odmowa przy braku GP_INSTANCE_ID pada
    // PRZED transakcją workflow — zero wiersza dedupe, zero uprawnień. Nazwana
    // klasa, osobny log z kodem; zdarzenie zostaje do ponowienia po
    // konfiguracji instancji (rzut dalej), bez częściowego zapisu.
    if (isRuntimeInstanceIdentityError(err)) {
      logger.error?.(
        `[stripe-payment-audit] ${eventName} refused: ` +
          `error_code=${RUNTIME_INSTANCE_UNCONFIGURED_ERROR_CODE} ` +
          `(GP_INSTANCE_ID nieskonfigurowany) — zero zapisów, zdarzenie do ponowienia`
      )
      throw err
    }
    logger.error?.(
      `[stripe-payment-audit] ${eventName} failed: ${error.name}: ${error.message}; ` +
        `payload_keys=${Object.keys(event.data ?? {}).sort().join(",")}`
    )
    throw err
  }
  }
}

export const config: SubscriberConfig = {
  event: [...STRIPE_PAYMENT_EVENTS],
}

export async function hydrateStripePaymentAuditPayload(
  eventName: StripePaymentEventName,
  data: StripePaymentAuditPayload,
  container: { resolve: (key: string) => unknown },
  logger: LoggerLike,
  options: { requireMarket?: boolean } = {}
): Promise<StripePaymentAuditPayload> {
  if (
    data.event_id &&
    data.payment_intent_id &&
    data.request_id &&
    (!options.requireMarket || readString((data as Record<string, unknown>).market_id))
  ) {
    return data
  }

  const paymentId = readString((data as Record<string, unknown>).id) ?? data.payment_id
  if (!paymentId) {
    return data
  }

  let db: KnexLike
  try {
    db = container.resolve(ContainerRegistrationKeys.PG_CONNECTION) as KnexLike
  } catch {
    return data
  }

  const result = await db.raw(
    `
      SELECT
        p.id AS payment_id,
        p.amount AS amount_minor,
        p.currency_code,
        p.data AS payment_data,
        p.metadata AS payment_metadata,
        ps.data AS session_data,
        ps.metadata AS session_metadata,
        opc.order_id,
        o.metadata AS order_metadata,
        o.sales_channel_id
      FROM payment p
      LEFT JOIN payment_session ps
        ON ps.id = p.payment_session_id
       AND ps.deleted_at IS NULL
      LEFT JOIN order_payment_collection opc
        ON opc.payment_collection_id = p.payment_collection_id
       AND opc.deleted_at IS NULL
      LEFT JOIN "order" o
        ON o.id = opc.order_id
       AND o.deleted_at IS NULL
      WHERE p.id = ?
        AND p.deleted_at IS NULL
      LIMIT 1
    `,
    [paymentId]
  )
  const row = result.rows?.[0] as Record<string, unknown> | undefined
  if (!row) {
    return {
      ...data,
      event_id: data.event_id ?? `medusa:${eventName}:${paymentId}`,
      request_id: data.request_id ?? `medusa:${eventName}:${paymentId}`,
      payment_id: data.payment_id ?? paymentId,
      payment_intent_id: data.payment_intent_id ?? paymentId,
      payment_method_type: data.payment_method_type ?? "unknown",
      processing_country: data.processing_country ?? "unknown",
    }
  }

  const paymentData = objectValue(row.payment_data)
  const sessionData = objectValue(row.session_data)
  const paymentMetadata = objectValue(row.payment_metadata)
  const sessionMetadata = objectValue(row.session_metadata)
  const orderMetadata = objectValue(row.order_metadata)
  const paymentIntentId =
    data.payment_intent_id ??
    readNestedString(paymentData, ["id"]) ??
    readNestedString(paymentData, ["payment_intent"]) ??
    readNestedString(sessionData, ["id"]) ??
    readNestedString(sessionData, ["payment_intent"]) ??
    parsePaymentIntentFromClientSecret(readNestedString(paymentData, ["client_secret"])) ??
    parsePaymentIntentFromClientSecret(readNestedString(sessionData, ["client_secret"])) ??
    paymentId

  const marketId =
    data.market_id ??
    readNestedString(orderMetadata, ["gp", "market_id"]) ??
    readNestedString(orderMetadata, ["market_id"]) ??
    readNestedString(paymentMetadata, ["market_id"]) ??
    readNestedString(sessionMetadata, ["market_id"]) ??
    null

  // C4: the only translator event→payload is here. Native Medusa
  // `payment.refunded` carries just `{ id: <payment_id> }` (see
  // core-flows refund-payment workflow `emitEventStep`), so refund fields MUST
  // be hydrated from the DB — they are NOT on the event. Without this the
  // envelope would always emit refund_amount=undefined / refund_reason=
  // "unspecified" / refund_id missing in production (test payloads inject them
  // directly and masked the gap).
  const refundFields =
    eventName === "payment.refunded"
      ? await hydrateRefundFields(db, paymentId, paymentData, data)
      : {}

  const fallbackFields = [
    data.event_id ? null : "event_id",
    data.request_id ? null : "request_id",
    data.payment_method_type ? null : "payment_method_type",
    data.processing_country ? null : "processing_country",
  ].filter(Boolean)
  if (fallbackFields.length > 0) {
    logger.warn?.(
      `[stripe-payment-audit] ${eventName} hydrated fallback fields: ${fallbackFields.join(",")}`
    )
  }

  const paymentFailure = extractStripeFailureDetails(paymentData, paymentMetadata)
  const sessionFailure = extractStripeFailureDetails(sessionData, sessionMetadata)
  const hydratedFailureCode =
    data.failure_code ??
    paymentFailure.failure_code ??
    sessionFailure.failure_code ??
    (eventName === "payment.failed" ? MISSING_FAILURE_METADATA_CODE : null)
  const hydratedDeclineCode =
    data.decline_code ?? paymentFailure.decline_code ?? sessionFailure.decline_code ?? null

  if (eventName === "payment.failed" && hydratedFailureCode === MISSING_FAILURE_METADATA_CODE) {
    logger.warn?.(
      `[stripe-payment-audit] ${eventName} payment_id=${paymentId} missing failure metadata; ` +
        `persisting support/manual-review sentinel`
    )
  }

  return {
    ...data,
    event_id:
      data.event_id ??
      readNestedString(paymentData, ["event_id"]) ??
      readNestedString(paymentMetadata, ["event_id"]) ??
      `medusa:${eventName}:${paymentId}`,
    request_id:
      data.request_id ??
      readNestedString(paymentData, ["request_id"]) ??
      readNestedString(paymentData, ["request", "id"]) ??
      readNestedString(paymentMetadata, ["request_id"]) ??
      `medusa:${eventName}:${paymentId}`,
    payment_id: data.payment_id ?? paymentId,
    payment_intent_id: paymentIntentId,
    order_id: data.order_id ?? readString(row.order_id),
    market_id: marketId,
    payment_method_type:
      data.payment_method_type ??
      readNestedString(paymentData, ["payment_method_type"]) ??
      readNestedString(paymentData, ["payment_method_details", "type"]) ??
      readFirstString(paymentData.payment_method_types) ??
      "unknown",
    failure_code: hydratedFailureCode,
    decline_code: hydratedDeclineCode,
    processing_country:
      data.processing_country ??
      readNestedString(paymentData, ["processing_country"]) ??
      readNestedString(paymentData, ["payment_method_details", "card", "country"]) ??
      "unknown",
    amount_minor:
      data.amount_minor ??
      (typeof row.amount_minor === "number" ? row.amount_minor : Number(row.amount_minor ?? 0)),
    currency: data.currency ?? readString(row.currency_code)?.toUpperCase(),
    ...refundFields,
  }
}

// C4: hydrate Stripe refund fields from the Medusa `refund` table (latest
// refund of the payment). `refund.amount` is treated as the audit/display
// amount consistent with the existing `p.amount AS amount_minor` convention
// inherited from Story 1.3 (no provider call consumes it — no unit-conversion
// risk, M3). `refund_id` (Stripe `re_*`) is best-effort from refund.metadata;
// Medusa's native refund record does not guarantee the Stripe id, so a missing
// value falls back to `null` (explicit — surfaced as a loud reconcile `warn`
// downstream, NOT a silent omission). See Dev Agent Record note.
async function hydrateRefundFields(
  db: KnexLike,
  paymentId: string,
  paymentData: Record<string, unknown>,
  data: StripePaymentAuditPayload
): Promise<Partial<StripePaymentAuditPayload>> {
  let result: { rows?: unknown[] }
  try {
    result = await db.raw(
      `
        SELECT
          r.id            AS medusa_refund_id,
          r.amount        AS refund_amount,
          r.note          AS refund_note,
          r.metadata      AS refund_metadata,
          rr.code         AS reason_code,
          rr.label        AS reason_label
        FROM refund r
        LEFT JOIN refund_reason rr
          ON rr.id = r.refund_reason_id
         AND rr.deleted_at IS NULL
        WHERE r.payment_id = ?
          AND r.deleted_at IS NULL
        ORDER BY r.created_at DESC
        LIMIT 1
      `,
      [paymentId]
    )
  } catch {
    return {}
  }

  const row = result.rows?.[0] as Record<string, unknown> | undefined
  if (!row) return {}

  const refundMetadata = objectValue(row.refund_metadata)
  const refundAmountRaw =
    typeof row.refund_amount === "number"
      ? row.refund_amount
      : Number(row.refund_amount ?? Number.NaN)

  return {
    refund_id:
      data.refund_id ??
      readNestedString(refundMetadata, ["stripe_refund_id"]) ??
      readNestedString(refundMetadata, ["refund_id"]) ??
      readNestedString(refundMetadata, ["id"]) ??
      readNestedString(paymentData, ["latest_charge", "refund"]) ??
      null,
    refund_amount:
      data.refund_amount ?? (Number.isFinite(refundAmountRaw) ? refundAmountRaw : null),
    refund_reason:
      data.refund_reason ??
      readNestedString(refundMetadata, ["reason"]) ??
      readString(row.reason_code) ??
      readString(row.reason_label) ??
      readString(row.refund_note) ??
      null,
  }
}

function objectValue(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {}
}

function readString(value: unknown): string | undefined {
  return typeof value === "string" && value.trim() ? value.trim() : undefined
}

function readNestedString(
  source: Record<string, unknown>,
  path: string[]
): string | undefined {
  let current: unknown = source
  for (const segment of path) {
    if (!current || typeof current !== "object" || Array.isArray(current)) return undefined
    current = (current as Record<string, unknown>)[segment]
  }
  return readString(current)
}

function readFirstString(value: unknown): string | undefined {
  if (!Array.isArray(value)) return undefined
  return value.map(readString).find(Boolean)
}

function parsePaymentIntentFromClientSecret(value: string | undefined): string | undefined {
  if (!value) return undefined
  const marker = "_secret_"
  const index = value.indexOf(marker)
  return index > 0 ? value.slice(0, index) : undefined
}
