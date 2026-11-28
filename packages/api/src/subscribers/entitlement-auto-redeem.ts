// AUTHORED Story 2.9 (BE-8); WIRED when booking-confirmation event surface available.
//
// T0 recon on pinned SHA 99c397987bbc: no booking.confirmed / appointment.confirmed
// event exists in GP/backend/packages/api/src/subscribers/ or any Mercur module.
// Event name `gp.booking.appointment_confirmed.v1` is authored per GP naming convention.
//
// Apply-path: replace config.event with the real event name once Mercur surfaces a
// booking-confirmation event. The payload shape (entitlement_id / order_id / booking_ref)
// must be aligned to the actual event schema at wiring time.
//
// named_retry_slot: v1.9.0+ when booking module event surface is confirmed available.

import type { SubscriberArgs, SubscriberConfig } from "@medusajs/framework"

import {
  shouldAutoRedeemOnBookingConfirm,
  EntitlementTransitionError,
} from "../modules/voucher/models/entitlement"
import {
  createRedeemEntitlementWorkflowFromScope,
  EntitlementNotFoundError,
} from "../modules/voucher/workflows/redeem-entitlement"
import { resolveMoneyPathPgPool } from "../lib/rls-connection-source"
import { runInSystemMarketContext, type SystemExecutionOrigin } from "../lib/system-market-context"
import { resolveSystemMarketRoster } from "../lib/system-market-roster"

/**
 * v1.17.0 Story 4.1 fix (S1-R5 HIGH): subscriber działa poza żądaniem HTTP, a pula
 * PG_CONNECTION jest łatana hookiem RLS (odmowa bez `market_id` w ALS). Odczyt
 * `policy_snapshot` i realizacja biegną więc pod nośnikiem `runInSystemMarketContext`
 * (AD-21): rynek z payloadu (`market_id`), a bez niego — per rynek rosteru instancji
 * (RLS `market_isolation` pokazuje wiersz wyłącznie w jego rynku).
 */
export const AUTO_REDEEM_ORIGIN: SystemExecutionOrigin = {
  surface: "subscriber",
  name: "entitlement-auto-redeem",
}

/**
 * Znacznik logu emitowany WYŁĄCZNIE po wykonaniu ścieżki bazodanowej (odczyt
 * `policy_snapshot` pod kontekstem rynku). Uprząż `job-tick-sweeper-nonempty`
 * liczy ten znacznik — wczesne powroty (brak `entitlement_id`, błąd puli) go nie niosą.
 */
export const AUTO_REDEEM_DB_PATH_MARKER = "[entitlement-auto-redeem] db_path" as const

type LoggerLike = {
  info?: (message: string) => void
  warn?: (message: string) => void
  error?: (message: string, error?: unknown) => void
}

/**
 * Payload shape for the authored booking-confirmation event.
 * Align to actual schema when wiring to a real event surface.
 */
type BookingConfirmedPayload = {
  entitlement_id?: string
  order_id?: string
  booking_id?: string
  booking_ref?: string
  /** Rynek uprawnienia, gdy zdarzenie go niesie; bez niego — roster instancji. */
  market_id?: string
}

function resolveLogger(
  container: Record<string, unknown> | undefined
): LoggerLike {
  const direct = container?.logger as LoggerLike | undefined
  if (direct) return direct
  const resolver = container?.resolve as ((k: string) => unknown) | undefined
  if (typeof resolver === "function") {
    try {
      return (resolver("logger") as LoggerLike | undefined) ?? console
    } catch {
      return console
    }
  }
  return console
}

async function onBookingConfirmed({
  event,
  container,
}: SubscriberArgs<BookingConfirmedPayload>): Promise<void> {
  const logger = resolveLogger(
    container as unknown as Record<string, unknown>
  )

  const entitlementId = event.data?.entitlement_id
  if (!entitlementId) {
    logger.warn?.(
      "[entitlement-auto-redeem] booking-confirmed payload missing entitlement_id — skipping"
    )
    return
  }

  // Determine booking reference for idempotency_key derivation.
  // NOTE (L1): If none of booking_ref/booking_id/order_id is present, we fall
  // back to entitlementId. This is safe because each entitlement can only reach
  // REDEEMED_FULL once (state machine idempotency prevents a second redeem for
  // the same entitlement regardless of booking_ref). However, at wiring time
  // (v1.9.0+) the real event payload MUST include a booking reference to make
  // the idempotency_key semantically meaningful across different bookings.
  const bookingRef =
    event.data?.booking_ref ??
    event.data?.booking_id ??
    event.data?.order_id ??
    entitlementId
  if (
    !event.data?.booking_ref &&
    !event.data?.booking_id &&
    !event.data?.order_id
  ) {
    logger.warn?.(
      `[entitlement-auto-redeem] no booking_ref/booking_id/order_id in event payload ` +
        `for entitlement_id=${entitlementId} — falling back to entitlement_id as booking_ref. ` +
        `Ensure the real event payload includes a booking reference at wiring time.`
    )
  }

  const scope = container as unknown as { resolve: (k: string) => unknown }
  const workflow = createRedeemEntitlementWorkflowFromScope(scope)

  // AUTHORED STUB NOTE (M1): This block makes a separate DB read for policy_snapshot
  // outside the workflow's FOR UPDATE transaction. This is safe because policy_snapshot
  // is immutable post-ISSUED (regulamin §12 / AC1), so the gate decision cannot be
  // invalidated by a concurrent write. When wiring to a real event surface (v1.9.0+),
  // consider reading policy_snapshot inside the workflow transaction to reduce
  // connection churn (apply-path: extend RedeemEntitlementTx.getEntitlementForUpdate
  // to return the snapshot so the caller can evaluate the gate without a second query).
  let entitlement: { policy_snapshot: Record<string, unknown> } | null = null
  let entitlementMarket: string | null = null
  try {
    // v1.17.0 Story 4.1 (AD-81): WYŁĄCZNIE PG_CONNECTION — bez `__pg_pool__`.
    const pool = resolveMoneyPathPgPool<{
      connect: () => Promise<{
        query: (sql: string, vals: unknown[]) => Promise<{ rows: unknown[] }>
        release: () => void
      }>
    }>(scope, "entitlement-auto-redeem")
    const payloadMarket = event.data?.market_id
    const markets = payloadMarket
      ? [payloadMarket]
      : await resolveSystemMarketRoster(scope, AUTO_REDEEM_ORIGIN, {
          error: (m, meta) => logger.error?.(m, meta),
        })
    for (const marketId of markets) {
      const [row] = await runInSystemMarketContext(
        {
          markets: [marketId],
          instanceId: process.env.GP_INSTANCE_ID,
          origin: AUTO_REDEEM_ORIGIN,
          logger: { error: (m, meta) => logger.error?.(m, meta) },
        },
        async () => {
          const client = await pool.connect()
          try {
            const result = await client.query(
              "SELECT policy_snapshot FROM entitlement_instance WHERE id = $1",
              [entitlementId]
            )
            return (result.rows[0] as { policy_snapshot: Record<string, unknown> } | undefined) ?? null
          } finally {
            client.release()
          }
        }
      )
      logger.info?.(
        `${AUTO_REDEEM_DB_PATH_MARKER} market_id=${marketId} entitlement_id=${entitlementId} found=${row ? "true" : "false"}`
      )
      if (row) {
        entitlement = row
        entitlementMarket = marketId
        break
      }
    }
  } catch (err) {
    logger.warn?.(
      `[entitlement-auto-redeem] could not fetch policy_snapshot for ` +
        `entitlement_id=${entitlementId} — skipping: ${(err as Error)?.message ?? String(err)}`
    )
    return
  }

  if (!entitlement) {
    logger.warn?.(
      `[entitlement-auto-redeem] entitlement_id=${entitlementId} not found — skipping`
    )
    return
  }

  // Gate: only auto-redeem if policy_snapshot says so (enabled=true + trigger=on_appointment_confirm).
  if (!shouldAutoRedeemOnBookingConfirm(entitlement.policy_snapshot)) {
    logger.info?.(
      `[entitlement-auto-redeem] auto_redeem gate false for entitlement_id=${entitlementId} — no-op`
    )
    return
  }

  try {
    const [result] = await runInSystemMarketContext(
      {
        markets: [entitlementMarket as string],
        instanceId: process.env.GP_INSTANCE_ID,
        origin: AUTO_REDEEM_ORIGIN,
        logger: { error: (m, meta) => logger.error?.(m, meta) },
      },
      () =>
        workflow.redeem({
          entitlement_id: entitlementId,
          booking_ref: bookingRef,
        })
    )

    if (result.idempotent) {
      logger.info?.(
        `[entitlement-auto-redeem] idempotent: entitlement_id=${entitlementId} ` +
          `already REDEEMED_FULL — no-op`
      )
    } else {
      logger.info?.(
        `[entitlement-auto-redeem] redeemed entitlement_id=${entitlementId} ` +
          `idempotency_key=${result.event.idempotency_key}`
      )
    }
  } catch (err) {
    if (err instanceof EntitlementTransitionError) {
      // State machine rejected the transition → idempotent no-op (AC4).
      logger.info?.(
        `[entitlement-auto-redeem] transition rejected (idempotent no-op) ` +
          `entitlement_id=${entitlementId}: ${err.message}`
      )
      return
    }
    if (err instanceof EntitlementNotFoundError) {
      logger.warn?.(
        `[entitlement-auto-redeem] entitlement_id=${entitlementId} not found during redeem — skipping`
      )
      return
    }
    // Unexpected error — fail loud so Medusa DLQ infrastructure can pick it up.
    logger.error?.(
      `[entitlement-auto-redeem] error redeeming entitlement_id=${entitlementId}: ` +
        `${(err as Error)?.message ?? String(err)}`,
      err
    )
    throw err
  }
}

export default onBookingConfirmed

// AUTHORED: replace with real booking-confirmation event name when available.
export const config: SubscriberConfig = {
  event: "gp.booking.appointment_confirmed.v1",
}
