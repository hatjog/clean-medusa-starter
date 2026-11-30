import { createHash } from "node:crypto"
import { ContainerRegistrationKeys } from "@medusajs/framework/utils"
import { writeStripeRefundRecoveryWithoutMarketContext } from "../rls-pool-hook"
import { REFUND_INGRESS_RECOVERY_REASONS, REFUND_INGRESS_RECOVERY_SOURCE } from "./refund-ingress-recovery-sql"
import { RefundWorkflowRefusal } from "./refund-workflow-refusal"
import { alertIdOf } from "../alert-delivery-durable"
import { resolveRuntimeInstanceId } from "../market-context"
import { currencyMinorExponent, fromPgInt8, MinorUnitsRefusalError } from "./numeric-minor"
import { resolvePaymentIntentLink, type ResolvedPaymentIntentOrder } from "./stripe-payment-intent-link"
import { resolveWebhookPgHandle } from "./stripe-payment-intent-transport"
import { resolveSystemMarketRoster, runInSingleMarketContext } from "../system-market-roster"
import { createStripePaymentAuditWorkflowFromScope } from "../../workflows/payment/stripe-payment-audit"

const ORIGIN = { surface: "workflow" as const, name: "stripe-refund-ingress" }

type Scope = { resolve: (key: string) => unknown }
type Logger = { error: (message: string, meta?: unknown) => void }

export type StripeRefundIngressResult = {
  status: number
  body: Record<string, unknown>
}

class RefundIngressRefusal extends Error {
  constructor(readonly status: number, readonly reason: string) {
    super(reason)
    this.name = "RefundIngressRefusal"
  }
}

function object(value: unknown): Record<string, unknown> {
  return value !== null && typeof value === "object" ? value as Record<string, unknown> : {}
}

function canonicalId(value: unknown, reason: string): string {
  if (typeof value !== "string" || !value || value.trim() !== value) {
    throw new RefundIngressRefusal(400, reason)
  }
  return value
}

export async function handleStripeRefundIngress(
  scope: Scope,
  input: unknown,
  logger: Logger
): Promise<StripeRefundIngressResult> {
  try {
    const event = object(input)
    const eventId = canonicalId(event.id, "stripe_event_id_invalid")
    if (!resolveRuntimeInstanceId()) throw new RefundIngressRefusal(500, "gp_instance_id_missing")
    const charge = object(object(event.data).object)
    const paymentIntent = charge.payment_intent
    const paymentIntentId = canonicalId(
      typeof paymentIntent === "string" ? paymentIntent : object(paymentIntent).id,
      "refund_payment_intent_id_missing"
    )
    const amount = fromPgInt8(charge.amount)
    const refunded = fromPgInt8(charge.amount_refunded)
    if (amount <= 0 || refunded <= 0 || refunded > amount) {
      throw new RefundIngressRefusal(422, "refund_amount_invalid")
    }
    // charge.amount_refunded jest kumulatywne; workflow obsługuje wyłącznie pełny zwrot.
    if (refunded !== amount) throw new RefundIngressRefusal(422, "partial_refund_unsupported")
    const currency = canonicalId(charge.currency, "refund_currency_missing").toUpperCase()
    currencyMinorExponent(currency)
    const markets = await resolveSystemMarketRoster(scope, ORIGIN, logger)
    const orders = new Map<string, ResolvedPaymentIntentOrder>()
    for (const marketId of markets) {
      await runInSingleMarketContext(marketId, ORIGIN, logger, async () => {
        const handle = await resolveWebhookPgHandle(scope)
        if (!handle) throw new RefundIngressRefusal(500, "pg_connect_failed")
        try {
          const resolution = await resolvePaymentIntentLink(handle.client, { payment_intent_id: paymentIntentId })
          if (!resolution.ok) {
            if (resolution.reason === "link_unresolved" || resolution.reason === "order_not_found") return
            throw new RefundIngressRefusal(422, resolution.reason)
          }
          for (const order of resolution.orders) {
            if (!markets.includes(order.market_id)) throw new RefundIngressRefusal(403, "refund_market_outside_roster")
            if (order.market_id === marketId) orders.set(order.order_id, order)
          }
        } finally {
          handle.release()
        }
      })
    }
    if (orders.size === 0) throw new RefundIngressRefusal(422, "refund_link_unresolved")
    const details = object(charge.payment_method_details)
    const refunds = object(charge.refunds).data
    const singleRefund = Array.isArray(refunds) && refunds.length === 1 ? object(refunds[0]) : {}
    const refundId = singleRefund.status === "succeeded" && singleRefund.amount === refunded && typeof singleRefund.id === "string"
      ? singleRefund.id : undefined
    let recoveryCount = 0
    const workflowRefusals: RefundWorkflowRefusal[] = []
    for (const order of orders.values()) {
      try {
        const result = await runInSingleMarketContext(order.market_id, ORIGIN, logger, async () => {
          const workflow = createStripePaymentAuditWorkflowFromScope(scope)
          return workflow.process("payment.refunded", {
            event_id: eventId + ":refund:" + order.order_id,
            request_id: eventId,
            payment_intent_id: paymentIntentId,
            order_id: order.order_id,
            market_id: order.market_id,
            amount_minor: amount,
            refund_amount: refunded,
            refund_id: refundId,
            refund_reason: "stripe_charge_refunded",
            currency,
            payment_method_type: typeof details.type === "string" ? details.type : "unknown",
            processing_country: typeof object(details.card).country === "string" ? object(details.card).country as string : "unknown",
          })
        })
        recoveryCount += result.refundRevocation?.bridge_recovery_ids?.length ?? 0
      } catch (error) {
        if (!(error instanceof RefundWorkflowRefusal)) throw error
        // withTransaction odrzuca dopiero po rollbacku. Osobny podmiot odzysku
        // dla każdej odmówionej jednostki; ACK nie ucina pozostałych zamówień.
        try {
          await recordIngressRefusal(scope, input, error.reason, error.context)
        } catch {
          throw new RefundIngressRefusal(500, "refund_recovery_store_unavailable")
        }
        workflowRefusals.push(error)
        recoveryCount++
      }
    }
    if (workflowRefusals.length > 0) {
      return { status: 200, body: { received: true, refund_processed: false, recovery_recorded: true,
        reason: workflowRefusals[0].reason, orders_count: orders.size, recovery_count: recoveryCount,
        refused_orders_count: workflowRefusals.length } }
    }
    return { status: 200, body: { received: true, refund_processed: true, orders_count: orders.size, recovery_count: recoveryCount } }
  } catch (error) {
    const refusal = error instanceof RefundIngressRefusal
      ? error : error instanceof MinorUnitsRefusalError
        ? new RefundIngressRefusal(422, "refund_amount_or_currency_invalid")
        : new RefundIngressRefusal(500, "refund_processing_failed")
    if ((REFUND_INGRESS_RECOVERY_REASONS as readonly string[]).includes(refusal.reason)) {
      try {
        await recordIngressRefusal(scope, input, refusal.reason)
        return { status: 200, body: { received: true, refund_processed: false, recovery_recorded: true, reason: refusal.reason } }
      } catch {
        logger.error("[stripe-refund-ingress] refund_recovery_store_unavailable")
        return { status: 500, body: { type: "refund_refused", reason: "refund_recovery_store_unavailable" } }
      }
    }
    logger.error("[stripe-refund-ingress] " + refusal.reason)
    return { status: refusal.status, body: { type: "refund_refused", reason: refusal.reason } }
  }
}

async function recordIngressRefusal(
  scope: Scope, input: unknown, reason: string,
  workflowRefusal?: RefundWorkflowRefusal["context"]
): Promise<void> {
  const instanceId = resolveRuntimeInstanceId()
  if (!instanceId) throw new Error("gp_instance_id_missing")
  const event = object(input), charge = object(object(event.data).object)
  const eventId = canonicalId(event.id, "stripe_event_id_invalid")
  const optionalId = (value: unknown): string | null =>
    typeof value === "string" && value.length > 0 && value.trim() === value ? value : null
  const paymentIntentId = optionalId(typeof charge.payment_intent === "string"
    ? charge.payment_intent : object(charge.payment_intent).id)
  const chargeId = optionalId(charge.id)
  const subjectId = paymentIntentId ?? canonicalId(chargeId, "refund_charge_id_missing")
  const safeRaw = (value: unknown) => typeof value === "string" || typeof value === "number" ? String(value) : null
  let minor: number | null = null
  try { minor = fromPgInt8(charge.amount_refunded) } catch (error) {
    if (!(error instanceof MinorUnitsRefusalError)) throw error
  }
  const payload = {
    stripe_event_id: eventId, payment_intent_id: paymentIntentId,
    charge_id: chargeId,
    refund_ids: Array.isArray(object(charge.refunds).data)
      ? (object(charge.refunds).data as unknown[]).map(value => object(value).id).filter(value => typeof value === "string") : [],
    amount_minor: minor, amount_minor_raw: safeRaw(charge.amount_refunded),
    charged_amount_minor_raw: safeRaw(charge.amount), currency: typeof charge.currency === "string" ? charge.currency.toUpperCase() : null,
    reason,
    ...(workflowRefusal ? { workflow_refusal: workflowRefusal } : {}),
  }
  // Zachowuje klucz istniejących odmów ingressu; workflow dodaje zakres order.
  const recoveryKey = instanceId + "\0" + eventId + (workflowRefusal ? "\0" + workflowRefusal.order_id : "")
  const id = "refund_ingress_" + createHash("sha256").update(recoveryKey).digest("hex")
  const now = new Date()
  const alertId = alertIdOf({ source: REFUND_INGRESS_RECOVERY_SOURCE, market_id: null, dedup_key: id }, "1970-01-01")
  const db = scope.resolve(ContainerRegistrationKeys.PG_CONNECTION) as Parameters<typeof writeStripeRefundRecoveryWithoutMarketContext>[0]
  if (!db || typeof db.raw !== "function") throw new Error("refund_recovery_pg_connection_required")
  await writeStripeRefundRecoveryWithoutMarketContext(db, [id, instanceId, eventId, subjectId, reason,
    JSON.stringify(payload), now.toISOString(), alertId])
}
