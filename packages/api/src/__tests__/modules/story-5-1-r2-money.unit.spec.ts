import { GpStripeProviderService } from "../../modules/payment-stripe-multi-market/service"
import { buildRefundCopy } from "../../modules/voucher/entitlement-refund"
import { buildPaidExtendOffer, defaultPaidExtendMessage } from "../../modules/voucher/entitlement-extend"
import { formatMinorAmountForLocale } from "../../modules/voucher-delivery/notification-formatting"
import { formatVoucherValue } from "../../modules/voucher-delivery/multi-vendor-pdf"
import { minorUnits, percentageMinorUnits, MinorUnitsRefusalError } from "../../lib/payment/numeric-minor"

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

describe("Story 5.1 r2 DW-15-848 — rzeczywisty provider i wykładniki ISO", () => {
  it.each([[1234, "kwd"], [1000, "jpy"], [570, "pln"]])("SDK initiate/refund/update: %i %s pozostaje tą samą kwotą minor", async (amount, currency) => {
    const svc = service()
    const context = { idempotency_key: "stable-idempotency" }
    await svc.initiatePayment({ amount, currency_code: currency, data: {}, context })
    expect(svc.stripe_.paymentIntents.create).toHaveBeenCalledWith(expect.objectContaining({ amount, currency }), { idempotencyKey: context.idempotency_key })
    await svc.refundPayment({ amount, data: { id: "pi_fixture", currency }, context })
    expect(svc.stripe_.refunds.create).toHaveBeenCalledWith({ amount, payment_intent: "pi_fixture" }, { idempotencyKey: context.idempotency_key })
    await svc.updatePayment({ amount, currency_code: currency, data: { id: "pi_fixture" }, context })
    expect(svc.stripe_.paymentIntents.update).toHaveBeenCalledWith("pi_fixture", { amount }, { idempotencyKey: context.idempotency_key })
  })

  it("SDK retrieve i podpisany webhook KWD zachowują 1234 minor", async () => {
    const svc = service()
    expect((await svc.retrievePayment({ data: { id: "pi_fixture" } })).data.amount).toBe(1234)
    const result = await svc.getWebhookActionAndData({ data: {}, rawData: Buffer.from("fixture"), headers: { "stripe-signature": "fixture" } })
    expect(result.data.amount).toBe(1234)
  })

  it.each([
    ["payment_intent.succeeded", { amount_received: 1200 }, 1200],
    ["payment_intent.amount_capturable_updated", { amount_capturable: 600 }, 600],
    ["payment_intent.partially_funded", { next_action: { display_bank_transfer_instructions: { amount_remaining: 234 } } }, 234],
  ])("%s zachowuje semantykę pola kwoty upstream", async (type, fields, expected) => {
    const svc = service()
    svc.stripe_.webhooks.constructEvent.mockReturnValue({ type, data: { object: {
      id: "pi_fixture", amount: 1234, currency: "kwd", metadata: { session_id: "ps_fixture" }, ...fields as object,
    } } })
    const result = await svc.getWebhookActionAndData({ rawData: Buffer.from("fixture"), headers: { "stripe-signature": "fixture" } })
    expect(result.data.amount).toBe(expected)
  })

  it.each([1.5, "9007199254740993"])("odmowa kwoty %s przed SDK", async amount => {
    const svc = service()
    await expect(svc.initiatePayment({ amount, currency_code: "kwd", data: {} })).rejects.toBeInstanceOf(MinorUnitsRefusalError)
    expect(svc.stripe_.paymentIntents.create).not.toHaveBeenCalled()
  })

  it.each([[1000, "JPY", "1000"], [1234, "KWD", "1.234"]])("formatery %i %s korzystają z tabeli ISO", (amount, currency, display) => {
    expect(buildRefundCopy({ mechanism: "balance", refunded_amount_minor: amount, currency }).message).toContain(display + " " + currency)
    expect(defaultPaidExtendMessage(10, amount, currency)).toContain(display + " " + currency)
    expect(formatMinorAmountForLocale(amount, "en", currency)).toBe(display)
    expect(formatVoucherValue(amount, currency, "en")).toContain(currency === "JPY" ? "1,000" : "1.234")
  })
})

describe("Story 5.1 r2 DW-15-888 — całkowite kwoty i jawne zaokrąglenie", () => {
  it.each([[1, 50, 1], [1, 49.9, 0], [1001, 12.5, 125], [101, 50, 51], [9007199254740991, 100, 9007199254740991]])(
    "fee %i × %s%% = %i, połówki minor w górę", (amount, pct, result) => {
      expect(percentageMinorUnits(minorUnits(amount), pct)).toBe(result)
    })
  it("oferta extend nie obcina ułamka ani wartości poza bezpiecznym zakresem", () => {
    for (const remaining_minor of [1.5, Number.MAX_SAFE_INTEGER + 1, -1]) {
      expect(() => buildPaidExtendOffer({ remaining_minor, fee_pct: 10 })).toThrow()
    }
  })
})
