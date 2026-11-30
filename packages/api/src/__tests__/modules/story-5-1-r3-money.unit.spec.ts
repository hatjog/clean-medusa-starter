import BigNumberJS from "bignumber.js"
import { gpMinorToStripe } from "../../modules/payment-stripe-multi-market/amount-normalization"
import { GpStripeProviderService } from "../../modules/payment-stripe-multi-market/service"
import { MinorUnitsRefusalError } from "../../lib/payment/numeric-minor"

// Prawdziwa klasa GP → zainstalowany StripeProviderService/StripeBase.
// Jedynie ujście SDK jest atrapą; nie zastępujemy metod ani konwersji upstreamu.
function service() {
  const svc: any = new GpStripeProviderService({ logger: { error() {}, warn() {}, info() {} } }, {
    __allowLegacyExplicitKeys: true, apiKey: "sk_test_fixture", webhookSecret: "whsec_fixture",
  })
  const intent = (amount: number, currency: string) => ({ id: "pi_fixture", amount, amount_received: amount, currency, status: "requires_payment_method", metadata: { session_id: "ps_fixture" } })
  svc.stripe_ = {
    paymentIntents: {
      create: jest.fn(async (data: any) => intent(data.amount, data.currency)),
      update: jest.fn(async (_id: string, data: any) => intent(data.amount, "kwd")),
      retrieve: jest.fn(async () => intent(1234, "kwd")),
    },
    refunds: { create: jest.fn(async () => ({ id: "re_fixture" })) },
    webhooks: { constructEvent: jest.fn(() => ({ type: "payment_intent.succeeded", data: { object: intent(1234, "kwd") } })) },
  }
  return svc
}

describe("Story 5.1 r3 — dokładny BigNumberJS na granicy providera", () => {
  it.each(["initiate", "refund", "update"])("%s przekazuje BigNumberJS(1234) do SDK bez zmiany minor", async operation => {
    const svc = service(), amount = new BigNumberJS("1234")
    const context = { idempotency_key: "stable-big-number" }
    if (operation === "initiate") {
      await svc.initiatePayment({ amount, currency_code: "kwd", data: {}, context })
      expect(svc.stripe_.paymentIntents.create).toHaveBeenCalledWith(expect.objectContaining({ amount: 1234, currency: "kwd" }), { idempotencyKey: context.idempotency_key })
    } else if (operation === "refund") {
      await svc.refundPayment({ amount, data: { id: "pi_fixture", currency: "kwd" }, context })
      expect(svc.stripe_.refunds.create).toHaveBeenCalledWith({ amount: 1234, payment_intent: "pi_fixture" }, { idempotencyKey: context.idempotency_key })
    } else {
      await svc.updatePayment({ amount, currency_code: "kwd", data: { id: "pi_fixture" }, context })
      expect(svc.stripe_.paymentIntents.update).toHaveBeenCalledWith("pi_fixture", { amount: 1234 }, { idempotencyKey: context.idempotency_key })
    }
  })

  it("nie korzysta z toNumber/valueOf ani notacji wykładniczej", () => {
    const Decimal = BigNumberJS.clone({ EXPONENTIAL_AT: 2 })
    const value = new Decimal("9007199254740991")
    value.toNumber = () => { throw new Error("float forbidden") }
    value.valueOf = () => { throw new Error("valueOf forbidden") }
    expect(gpMinorToStripe(value, "kwd")).toBe(Number.MAX_SAFE_INTEGER)
  })

  it.each(["1234.5", "9007199254740993", "NaN", "Infinity"])("odmawia BigNumberJS(%s) przed każdym wywołaniem SDK", async value => {
    const svc = service(), amount = new BigNumberJS(value)
    await expect(svc.initiatePayment({ amount, currency_code: "kwd" })).rejects.toBeInstanceOf(MinorUnitsRefusalError)
    await expect(svc.refundPayment({ amount, data: { id: "pi_fixture", currency: "kwd" } })).rejects.toBeInstanceOf(MinorUnitsRefusalError)
    await expect(svc.updatePayment({ amount, currency_code: "kwd", data: { id: "pi_fixture" } })).rejects.toBeInstanceOf(MinorUnitsRefusalError)
    expect(svc.stripe_.paymentIntents.create).not.toHaveBeenCalled()
    expect(svc.stripe_.refunds.create).not.toHaveBeenCalled()
    expect(svc.stripe_.paymentIntents.update).not.toHaveBeenCalled()
  })
})
