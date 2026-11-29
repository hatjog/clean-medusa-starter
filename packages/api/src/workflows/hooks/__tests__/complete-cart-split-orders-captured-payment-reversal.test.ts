import { StepResponse } from "@medusajs/framework/workflows-sdk"
import { MathBN } from "@medusajs/framework/utils"
import { completeCartWithSplitOrdersWorkflow } from "@mercurjs/core/workflows"
import {
  invokeCapturedPaymentReversal,
  compensateCapturedPaymentReversal,
} from "../complete-cart-split-orders-captured-payment-reversal"
import { reportCompensationFailure } from "../../../lib/payment/money-path-compensation-registry"
import { deliverCompensationFailureAlarm } from "../../../api/middlewares/cart-completion-authorization-guard"

jest.mock("@mercurjs/core/workflows", () => ({
  completeCartWithSplitOrdersWorkflow: { hooks: { beforePaymentAuthorization: jest.fn() } },
}))
jest.mock("../../../lib/payment/money-path-compensation-registry", () => ({
  buildPurchaseCorrelationKey: (id: string) => `purchase:${id}`,
  reportCompensationFailure: jest.fn(async () => ({ persisted: true })),
}))
jest.mock("../../../api/middlewares/cart-completion-authorization-guard", () => ({
  deliverCompensationFailureAlarm: jest.fn(async () => ({ status: "delivered" })),
}))

function harness(options: { captured?: boolean; noPayment?: boolean; canceled?: boolean; refunds?: string[]; refundError?: boolean; refundThenThrow?: boolean; deleteError?: boolean; createError?: boolean; refundNoop?: boolean } = {}) {
  const calls: string[] = []
  const payment = { id: "pay_1", amount: "100.10", captured_at: options.captured === false ? null : "now", canceled_at: options.canceled ? "now" : null,
    refunds: (options.refunds ?? []).map(amount => ({ amount })) }
  const session = { id: "ps_1", payment_collection_id: "pc_1", provider_id: "pp_stripe", amount: "100.10", currency_code: "pln", data: { id: "pi_1", confirm: true }, context: { idempotency_key: "old" }, payment: options.noPayment ? null : payment }
  const service = {
    retrievePaymentSession: jest.fn(async () => session),
    refundPayment: jest.fn(async (input: { amount: string }) => {
      calls.push("refund")
      if (options.refundError) throw new Error("refund_provider_failed")
      if (!options.refundNoop) payment.refunds.push({ amount: String(input.amount) })
      if (options.refundThenThrow) throw new Error("refund_committed_then_failed")
    }),
    deletePaymentSession: jest.fn(async () => { calls.push("delete"); if (options.deleteError) throw new Error("session_delete_failed") }),
    createPaymentSession: jest.fn(async () => { calls.push("create"); if (options.createError) throw new Error("initiate_failed"); return { id: "ps_new" } }),
  }
  const graph = jest.fn(async () => ({ data: [{ id: "cart_1", sales_channel_id: "sc_1", payment_collection: { payment_sessions: [{ id: "ps_1", status: "pending" }] } }] }))
  const container = { resolve: (key: string) => {
    if (key === "payment") return service
    if (key === "query") return { graph }
    if (key === "logger") return { error: jest.fn() }
    throw new Error(`unexpected ${key}`)
  } }
  return { service, graph, calls, ctx: { container } as never }
}
const input = { cart_id: "cart_1", payment_session_id: "ps_1" }
beforeEach(() => jest.clearAllMocks())

it("registers invoke and reversal on the route workflow hook", () => {
  expect((completeCartWithSplitOrdersWorkflow.hooks as any).beforePaymentAuthorization).toBeDefined()
  // Registration is checked in an isolated module load so clearAllMocks cannot erase the proof.
  jest.isolateModules(() => {
    const workflow = require("@mercurjs/core/workflows").completeCartWithSplitOrdersWorkflow
    const hook = require("../complete-cart-split-orders-captured-payment-reversal")
    expect(workflow.hooks.beforePaymentAuthorization).toHaveBeenCalledWith(hook.invokeCapturedPaymentReversal, hook.compensateCapturedPaymentReversal)
  })
})
it("invoke snapshots a processable session; absent session is null without throwing", async () => {
  const h = harness()
  expect(await invokeCapturedPaymentReversal({ input: { cart_id: "cart_1" } }, h.ctx)).toEqual(new StepResponse(undefined, input))
  h.graph.mockResolvedValueOnce({ data: [] })
  expect(await invokeCapturedPaymentReversal({ input: { cart_id: "cart_1" } }, h.ctx)).toEqual(new StepResponse(undefined, null))
})
it.each([null, input])("S1 handler: requires_more without captured payment never refunds or recreates (%p)", async snapshot => {
  const h = harness({ captured: false, noPayment: true })
  await compensateCapturedPaymentReversal(snapshot, h.ctx)
  expect(h.calls).toEqual([])
  expect(reportCompensationFailure).not.toHaveBeenCalled()
})
it("S2 handler: canceled payment never refunds", async () => {
  const h = harness({ canceled: true })
  await compensateCapturedPaymentReversal(input, h.ctx)
  expect(h.calls).toEqual([])
})
it("S2 handler: uncaptured authorization belongs to core cancellation, never refund", async () => {
  const h = harness({ captured: false })
  await compensateCapturedPaymentReversal(input, h.ctx)
  expect(h.calls).toEqual([])
})
it("S3 handler: refunds the exact remainder once, deletes old session before creating a fresh one", async () => {
  const h = harness({ refunds: ["0.10", "30"] })
  await compensateCapturedPaymentReversal(input, h.ctx)
  expect(h.service.refundPayment).toHaveBeenCalledTimes(1)
  expect(h.service.refundPayment).toHaveBeenCalledWith(expect.objectContaining({ payment_id: "pay_1", amount: "70" }))
  expect(h.calls).toEqual(["refund", "delete", "create"])
  expect(h.service.createPaymentSession).toHaveBeenCalledWith("pc_1", expect.objectContaining({ data: {}, amount: "100.10", currency_code: "pln" }))
  expect(reportCompensationFailure).not.toHaveBeenCalled()
  expect(deliverCompensationFailureAlarm).not.toHaveBeenCalled()
})
it("S4 handler: refund error propagates, preserves old session, writes one failure and alarms", async () => {
  const h = harness({ refundError: true })
  await expect(compensateCapturedPaymentReversal(input, h.ctx)).rejects.toThrow("refund_provider_failed")
  expect(h.calls).toEqual(["refund"])
  expect(reportCompensationFailure).toHaveBeenCalledTimes(1)
  expect(reportCompensationFailure).toHaveBeenCalledWith(expect.anything(), null, [expect.objectContaining({
    failure_code: "cart_completion_failed_captured_payment_not_refunded", purchase_correlation_key: "purchase:pi_1",
  })])
  expect(deliverCompensationFailureAlarm).toHaveBeenCalledTimes(1)
})
it("a swallowed provider refund is detected by the postcondition", async () => {
  const h = harness({ refundNoop: true })
  await expect(compensateCapturedPaymentReversal(input, h.ctx)).rejects.toThrow("refund_postcondition_failed")
  expect(h.service.deletePaymentSession).not.toHaveBeenCalled()
})
it("recreation failure after confirmed refund has a distinct code; old session stays deleted", async () => {
  const h = harness({ createError: true })
  await expect(compensateCapturedPaymentReversal(input, h.ctx)).rejects.toThrow("initiate_failed")
  expect(reportCompensationFailure).toHaveBeenCalledWith(expect.anything(), null, [expect.objectContaining({
    failure_code: "cart_completion_refunded_session_not_recreated",
  })])
  expect(h.calls).toEqual(["refund", "delete", "create"])
})
it("fully refunded payment is not refunded twice, but its stale session is retired", async () => {
  const h = harness({ refunds: ["100.10"] })
  await compensateCapturedPaymentReversal(input, h.ctx)
  expect(h.service.refundPayment).not.toHaveBeenCalled()
  expect(h.calls).toEqual(["delete", "create"])
  expect(MathBN.sub("100.10", "0.10", "30").toString()).toBe("70")
})
it("refund persisted before an exception is classified as refunded, not as missing money", async () => {
  const h = harness({ refundThenThrow: true })
  await expect(compensateCapturedPaymentReversal(input, h.ctx)).rejects.toThrow("refund_committed_then_failed")
  expect(reportCompensationFailure).toHaveBeenCalledWith(expect.anything(), null, [expect.objectContaining({ failure_code: "cart_completion_refunded_session_not_recreated" })])
  expect(h.service.refundPayment).toHaveBeenCalledTimes(1)
  expect(deliverCompensationFailureAlarm).toHaveBeenCalledTimes(1)
})
it("delete failure after refund propagates and alarms without creating another session", async () => {
  const h = harness({ deleteError: true })
  await expect(compensateCapturedPaymentReversal(input, h.ctx)).rejects.toThrow("session_delete_failed")
  expect(reportCompensationFailure).toHaveBeenCalledWith(expect.anything(), null, [expect.objectContaining({ failure_code: "cart_completion_refunded_session_not_recreated" })])
  expect(h.service.createPaymentSession).not.toHaveBeenCalled()
  expect(h.service.refundPayment).toHaveBeenCalledTimes(1)
  expect(deliverCompensationFailureAlarm).toHaveBeenCalledTimes(1)
})
