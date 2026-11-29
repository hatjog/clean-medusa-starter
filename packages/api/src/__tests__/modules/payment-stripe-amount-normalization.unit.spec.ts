import { BigNumber } from "@medusajs/framework/utils"
import { gpMinorToStripe } from "../../modules/payment-stripe-multi-market/amount-normalization"
import { MinorUnitsRefusalError } from "../../lib/payment/numeric-minor"

describe("amount-normalization — GP i Stripe minor z jednej granicy", () => {
  it.each([[26000, "pln"], [1000, "jpy"], [1234, "kwd"]])("zachowuje %i %s", (value, currency) => {
    expect(gpMinorToStripe(value, currency)).toBe(value)
    expect(gpMinorToStripe(String(value), currency)).toBe(value)
    expect(gpMinorToStripe(new BigNumber(value), currency)).toBe(value)
  })
  it.each([null, undefined, 1.5, "1234.5", "9007199254740993"])("odmawia %s", value => {
    expect(() => gpMinorToStripe(value as never, "kwd")).toThrow(MinorUnitsRefusalError)
  })
  it("nie zgaduje wykładnika brakującej ani nieznanej waluty", () => {
    for (const currency of ["", "XXX"]) expect(() => gpMinorToStripe(1234, currency)).toThrow(MinorUnitsRefusalError)
  })
})
