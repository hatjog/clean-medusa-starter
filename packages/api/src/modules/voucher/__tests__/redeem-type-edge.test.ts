/**
 * v1.17.0 Story 5.4 AC5 (DW-15-179) — macierz typ uprawnienia → krawędź realizacji
 * albo NAZWANA odmowa z `reason`. Żaden typ nie kończy jako `422` bez powodu.
 */
import { describe, expect, it } from "@jest/globals"
import { ALL_ENTITLEMENT_TYPES, EntitlementInstanceState, EntitlementType } from "../models/entitlement"
import {
  ENTITLEMENT_TYPE_NOT_REDEEMABLE_REASON,
  InMemoryRedeemPartialStore,
  RedeemNotRedeemableError,
  RedeemPartialEntitlementOperation,
  RedeemUnsupportedEntitlementTypeError,
  resolveRedemptionEdge,
} from "../workflows/redeem-partial-entitlement"

const EXPECTED: Record<EntitlementType, "AMOUNT" | "UNIT" | "BUNDLE" | null> = {
  [EntitlementType.VOUCHER_AMOUNT]: "AMOUNT",
  [EntitlementType.CREDIT_PACK]: "AMOUNT",
  [EntitlementType.VOUCHER_SERVICE]: "UNIT", // człon 1a — rekonsyliacja
  [EntitlementType.BUNDLE]: "BUNDLE",
  [EntitlementType.SUBSCRIPTION_B2C]: null,
  [EntitlementType.SUBSCRIPTION_B2B]: null,
}

describe("Story 5.4 AC5 — każdy typ ma krawędź albo nazwaną odmowę", () => {
  it("macierz pokrywa WSZYSTKIE typy kanoniczne", () => {
    expect([...ALL_ENTITLEMENT_TYPES].sort()).toEqual(Object.keys(EXPECTED).sort())
  })

  it.each(ALL_ENTITLEMENT_TYPES.map((t) => [t]))("typ %s → oczekiwana krawędź", (type) => {
    expect(resolveRedemptionEdge(type)).toBe(EXPECTED[type])
  })

  it("odmowa typu niesie reason i entitlement_type, pozostaje RedeemNotRedeemableError", () => {
    const err = new RedeemUnsupportedEntitlementTypeError(EntitlementType.SUBSCRIPTION_B2C, "ent_x")
    expect(err).toBeInstanceOf(RedeemNotRedeemableError)
    expect(err.reason).toBe(ENTITLEMENT_TYPE_NOT_REDEEMABLE_REASON)
    expect(err.entitlement_type).toBe("SUBSCRIPTION_B2C")
  })

  it.each([[EntitlementType.SUBSCRIPTION_B2C], [EntitlementType.SUBSCRIPTION_B2B]])(
    "realizacja typu %s przez operację → RedeemUnsupportedEntitlementTypeError z reason",
    async (type) => {
      const store = new InMemoryRedeemPartialStore([
        {
          id: "ent_sub", entitlement_type: type, state: EntitlementInstanceState.ACTIVE, remaining_amount: 300,
          policy_snapshot: { transferability: "bearer" }, vat_classification: "MPV", market_id: "bonbeauty",
          sales_channel_id: "sc_bonbeauty", recipient_customer_id: null,
        } as any,
      ])
      const op = new RedeemPartialEntitlementOperation({
        store,
        events: { emit: async () => { throw new Error("unexpected emit") } },
        clock: () => new Date("2026-12-01T10:00:00Z"),
      })
      const err = await op
        .redeem({ entitlement_id: "ent_sub", idempotency_key: "k-sub", amount_minor: 100, currency: "PLN",
          voucher_net_minor: 244, voucher_vat_minor: 56, market_id: "bonbeauty", sales_channel_id: "sc_bonbeauty" } as any)
        .catch((e: unknown) => e)
      expect(err).toBeInstanceOf(RedeemUnsupportedEntitlementTypeError)
      expect((err as RedeemUnsupportedEntitlementTypeError).reason).toBe(ENTITLEMENT_TYPE_NOT_REDEEMABLE_REASON)
    }
  )
})
