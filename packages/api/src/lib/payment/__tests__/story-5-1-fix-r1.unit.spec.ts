import { StripePaymentAuditWorkflow, buildPaymentRefundedContractEvent } from "../../../workflows/payment/stripe-payment-audit"
import { MinorUnitsRefusalError } from "../numeric-minor"

describe("Story 5.1 fix R-3/R-7 — odmowa przed mutacją i jednostka refundu", () => {
  const payload = {
    event_id: "evt_fix", request_id: "req_fix", payment_intent_id: "pi_fix",
    order_id: "order_a", market_id: "bonbeauty", currency: "PLN",
    payment_method_type: "card", processing_country: "PL",
  }

  it.each(["payment.captured", "payment.refunded"] as const)(
    "%s: brak wymaganej kwoty odmawia przed acquire/dedupe/mutacją",
    async eventType => {
      const connect = jest.fn(async () => { throw new Error("nie wolno otworzyć transakcji") })
      const bus = { emit: jest.fn(async () => undefined) }
      const workflow = new StripePaymentAuditWorkflow({ connect }, bus)
      await expect(workflow.process(eventType, payload)).rejects.toBeInstanceOf(MinorUnitsRefusalError)
      expect(connect).not.toHaveBeenCalled()
      expect(bus.emit).not.toHaveBeenCalled()
    }
  )

  it("R-3: wspólny refund PI ma osobną kopertę na zamówienie i stabilny klucz powtórki", () => {
    const result = { event_id: "evt_fix", envelope: { currency: "PLN" } } as Parameters<typeof buildPaymentRefundedContractEvent>[0]
    const build = (order_id: string) => buildPaymentRefundedContractEvent(result, {
      ...payload, order_id, refund_id: "re_shared", refund_amount: 570,
    })
    expect(build("order_a").idempotency_key).not.toEqual(build("order_b").idempotency_key)
    const replay = buildPaymentRefundedContractEvent({ ...result, event_id: "evt_replay" }, {
      ...payload, order_id: "order_b", refund_id: "re_shared", refund_amount: 570,
    })
    expect(build("order_b").idempotency_key).toEqual(replay.idempotency_key)
    expect(build("order_a").payload).toMatchObject({ order_id: "order_a" })
    expect(build("order_b").payload).toMatchObject({ order_id: "order_b" })
  })

  it("R-3: konsument deduplikujący odbiera obie emitowane koperty wspólnego refundu", async () => {
    const received = new Map<string, Record<string, unknown>>()
    const workflow = new StripePaymentAuditWorkflow({ connect: async () => { throw new Error("emit nie otwiera transakcji") } }, { emit: async event => {
      if (event.name === "gp.payments.payment_refunded.v1") {
        const data = event.data as Record<string, unknown>
        if (!received.has(data.idempotency_key as string)) received.set(data.idempotency_key as string, data)
      }
    } })
    for (const [index, order_id] of ["order_a", "order_b", "order_a", "order_b"].entries()) {
      await workflow.emit({ event_id: "evt_" + index, deduplicated: false,
        envelope: { event_type: "payment.refunded", outcome: "refunded", currency: "PLN" },
        refundRevocation: { revoked_entitlement_ids: ["ent_" + order_id] },
      } as Parameters<typeof workflow.emit>[0], { ...payload, order_id, refund_id: "re_shared", refund_amount: 570 })
    }
    expect(received.size).toBe(2)
    expect([...received.values()].map(event => event.payload)).toEqual([
      expect.objectContaining({ order_id: "order_a", revoked_entitlement_ids: ["ent_order_a"] }),
      expect.objectContaining({ order_id: "order_b", revoked_entitlement_ids: ["ent_order_b"] }),
    ])
  })
})
