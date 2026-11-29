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
    if (orders.size === 0) throw new RefundIngressRefusal(503, "refund_link_unresolved")
    const details = object(charge.payment_method_details)
    const refunds = object(charge.refunds).data
    const singleRefund = Array.isArray(refunds) && refunds.length === 1 ? object(refunds[0]) : {}
    const refundId = singleRefund.status === "succeeded" && singleRefund.amount === refunded && typeof singleRefund.id === "string"
      ? singleRefund.id : undefined
    let recoveryCount = 0
    for (const order of orders.values()) {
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
    }
    return { status: 200, body: { received: true, refund_processed: true, orders_count: orders.size, recovery_count: recoveryCount } }
  } catch (error) {
    const refusal = error instanceof RefundIngressRefusal
      ? error : error instanceof MinorUnitsRefusalError
        ? new RefundIngressRefusal(422, "refund_amount_or_currency_invalid")
        : new RefundIngressRefusal(500, "refund_processing_failed")
    logger.error("[stripe-refund-ingress] " + refusal.reason)
    return { status: refusal.status, body: { type: "refund_refused", reason: refusal.reason } }
  }
}
