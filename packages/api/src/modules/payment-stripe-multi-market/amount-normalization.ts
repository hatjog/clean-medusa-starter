/** GP i Stripe przechowują minor; upstreamowa granica major nie bierze udziału. */
import type { BigNumberInput } from "@medusajs/framework/types"
import { currencyMinorExponent, fromMedusaBigNumber, fromPgNumeric, type MinorUnits } from "../../lib/payment/numeric-minor"

export function gpMinorToStripe(amount: BigNumberInput, currency: string): MinorUnits {
  currencyMinorExponent(currency)
  return typeof amount === "object" && amount !== null
    ? fromMedusaBigNumber(amount) : fromPgNumeric(amount)
}
