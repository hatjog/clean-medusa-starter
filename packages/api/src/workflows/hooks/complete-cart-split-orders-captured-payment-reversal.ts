/**
 * ADR-270 amendment 2026-11-28; DW-15-088, DW-15-504.
 * Owns captured-payment reversal for Mercur split orders. Refund directly:
 * refundPaymentsStep swallows provider errors and is unsafe for this carrier.
 * Deleting the old session relies on GP payment-stripe-multi-market's
 * deletePayment tolerance for Stripe PI succeeded (covered by provider tests).
 */
import type { IPaymentModuleService, MedusaContainer } from "@medusajs/framework/types"
import { ContainerRegistrationKeys, MathBN, Modules } from "@medusajs/framework/utils"
import { StepResponse } from "@medusajs/framework/workflows-sdk"
import { completeCartWithSplitOrdersWorkflow } from "@mercurjs/core/workflows"

import { deliverCompensationFailureAlarm } from "../../api/middlewares/cart-completion-authorization-guard"
import { marketContextStorage } from "../../lib/market-context"
import { CART_COMPLETION_DELIVERY_PATH } from "../../lib/payment/cart-completion-authorization-guard"
import { buildPurchaseCorrelationKey, reportCompensationFailure } from "../../lib/payment/money-path-compensation-registry"

type ReversalInput = { cart_id: string; payment_session_id: string }
type Context = { container: MedusaContainer }
type HookInput = { input: { cart_id: string } }
type CartSnapshot = {
  id: string
  sales_channel_id?: string
  payment_collection?: { payment_sessions?: { id: string; status: string }[] }
}
type CartQuery = {
  graph: (input: { entity: string; fields: string[]; filters: { id: string } }) => Promise<{ data: CartSnapshot[] }>
}

export async function invokeCapturedPaymentReversal({ input }: HookInput, { container }: Context) {
  const query = container.resolve<CartQuery>(ContainerRegistrationKeys.QUERY)
  const { data } = await query.graph({
    entity: "cart",
    fields: ["id", "payment_collection.payment_sessions.id", "payment_collection.payment_sessions.status"],
    filters: { id: input.cart_id },
  })
  // Same selection as validateCartPaymentsStep. Ordering across its query and
  // this query is not guaranteed; the multiple-session limitation is DW-15-088.
  const session = data[0]?.payment_collection?.payment_sessions?.find(ps =>
    ["pending", "requires_more", "authorized", "captured"].includes(ps.status)
  )
  return new StepResponse(undefined, session ? { cart_id: input.cart_id, payment_session_id: session.id } : null)
}

export async function compensateCapturedPaymentReversal(input: ReversalInput | null | undefined, { container }: Context) {
  if (!input) return
  const paymentModule = container.resolve<IPaymentModuleService>(Modules.PAYMENT)
  let failureCode = "cart_completion_captured_payment_probe_failed"
  let paymentIntentId = input.payment_session_id
  try {
    const session = await paymentModule.retrievePaymentSession(input.payment_session_id, {
      relations: ["payment", "payment.refunds"],
    })
    const payment = session.payment
    // S1/3DS and S2/manual authorization belong to the core cancellation step.
    if (!payment?.captured_at || payment.canceled_at) return
    paymentIntentId = String(session.data?.id ?? input.payment_session_id)
    failureCode = "cart_completion_failed_captured_payment_not_refunded"
    const remaining = MathBN.sub(payment.raw_amount ?? payment.amount,
      MathBN.sum(...(payment.refunds ?? []).map(refund => refund.raw_amount ?? refund.amount)))
    if (remaining.gt(0)) {
      await paymentModule.refundPayment({
        payment_id: payment.id,
        amount: remaining.toString(),
        note: "GP ADR-270: refunded due to split-orders cart completion failure",
      })
    }
    // Do not retire a session unless the durable payment state confirms refund.
    const refunded = await paymentModule.retrievePaymentSession(input.payment_session_id, {
      relations: ["payment", "payment.refunds"],
    })
    const confirmedPayment = refunded.payment
    if (!confirmedPayment || MathBN.lt(
      MathBN.sum(...(confirmedPayment.refunds ?? []).map(refund => refund.raw_amount ?? refund.amount)),
      confirmedPayment.raw_amount ?? confirmedPayment.amount
    )) throw new Error("refund_postcondition_failed")

    failureCode = "cart_completion_refunded_session_not_recreated"
    // Direct module calls avoid deletePaymentSessionsStep's swallowed errors
    // and compensation restoring an old, already refunded authorization.
    await paymentModule.deletePaymentSession(session.id)
    // Never copy PI data/confirm or the old idempotency key into a new session.
    await paymentModule.createPaymentSession(session.payment_collection_id, {
      provider_id: session.provider_id,
      amount: session.amount,
      currency_code: session.currency_code,
      data: {},
    })
  } catch (error) {
    // A provider call can fail after committing a refund. Re-read before
    // labeling the money outcome; failure of this probe keeps the original
    // not-refunded code and original exception rather than claiming success.
    if (failureCode === "cart_completion_failed_captured_payment_not_refunded") {
      try {
        const latest = await paymentModule.retrievePaymentSession(input.payment_session_id, { relations: ["payment", "payment.refunds"] })
        if (latest.payment && MathBN.gte(
          MathBN.sum(...(latest.payment.refunds ?? []).map(refund => refund.raw_amount ?? refund.amount)),
          latest.payment.raw_amount ?? latest.payment.amount
        )) failureCode = "cart_completion_refunded_session_not_recreated"
      } catch { /* Unknown refund state remains a failure and retains the provider error. */ }
    }
    // Writers acquire and release their own PG_CONNECTION leases sequentially;
    // never pass the failed saga's transaction handle to the failure registry.
    const query = container.resolve<CartQuery>(ContainerRegistrationKeys.QUERY)
    let marketId = marketContextStorage.getStore()?.market_id ?? null
    if (!marketId) {
      try {
        const { data } = await query.graph({ entity: "cart", fields: ["id", "sales_channel_id"], filters: { id: input.cart_id } })
        marketId = data[0]?.sales_channel_id ?? null
      } catch { /* The independent registry and alarm still report a failed cart lookup. */ }
    }
    const detail = error instanceof Error ? error.message : String(error)
    const reported = await reportCompensationFailure(container, null, [{
      market_id: marketId ?? "unknown",
      compensation_kind: "cart_payment_authorization_cancel",
      delivery_path: CART_COMPLETION_DELIVERY_PATH,
      stripe_event_id: `cart:${input.cart_id}:${input.payment_session_id}`,
      payment_intent_id: paymentIntentId,
      order_id: null,
      purchase_correlation_key: buildPurchaseCorrelationKey(paymentIntentId),
      failure_code: failureCode,
      failure_detail: detail,
    }])
    await deliverCompensationFailureAlarm({
      scope: container, cartId: input.cart_id, marketId,
      failureCode, detail, registryPersisted: reported.persisted,
      logger: container.resolve(ContainerRegistrationKeys.LOGGER),
    })
    throw error
  }
}

// Mercur 2.1.1's d.ts lists only validate, although createWorkflow exposes
// every createHook declared in the composer. Keep this augmentation local.
type ReversalHook = (invoke: typeof invokeCapturedPaymentReversal, compensate: typeof compensateCapturedPaymentReversal) => unknown
const hooks = completeCartWithSplitOrdersWorkflow.hooks as typeof completeCartWithSplitOrdersWorkflow.hooks & {
  beforePaymentAuthorization: ReversalHook
}
hooks.beforePaymentAuthorization(invokeCapturedPaymentReversal, compensateCapturedPaymentReversal)
