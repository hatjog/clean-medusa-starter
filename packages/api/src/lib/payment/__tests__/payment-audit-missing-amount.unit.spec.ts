import { MinorUnitsRefusalError } from "../numeric-minor"
import { buildPaymentPaidContractEvent, buildPaymentRefundedContractEvent } from "../../../workflows/payment/stripe-payment-audit"

describe("Story 5.1 — brak kwoty nie staje się zerem w kopercie pieniądza", () => {
  it.each([
    ["paid", buildPaymentPaidContractEvent],
    ["refunded", buildPaymentRefundedContractEvent],
  ] as const)("%s: brak źródła kwoty daje nazwaną odmowę", (_name, build) => {
    const result = { envelope: { currency: "PLN" } } as Parameters<typeof build>[0]
    expect(() => build(result, { order_id: "order", payment_intent_id: "pi", market_id: "bonbeauty" }))
      .toThrow(MinorUnitsRefusalError)
  })
})
