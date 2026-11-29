/**
 * state-event-producer-factory.unit.spec.ts — v1.17.0 Story 4.3 AC5 (KU-59.5, NFR-4).
 *
 * Fabryka producenta zmiany stanu odmawia utworzenia z NAZWANYM kodem, gdy
 * `Modules.EVENT_BUS` się nie rozwiązuje (wcześniej `catch → undefined`, czyli
 * producent bez szyny działał po cichu). Utworzenie bez błędu przy braku szyny
 * = czerwień tego testu (kontrola ujemna KU-59.5).
 */
import { describe, expect, it } from "@jest/globals"
import { Modules } from "@medusajs/framework/utils"

import {
  STATE_EVENT_PRODUCER_BUS_UNRESOLVED,
  resolveProducerEventBus,
} from "../../modules/voucher/state-event-producer"
import { createRefundEntitlementOperationFromScope } from "../../modules/voucher/workflows/refund-entitlement"
import { createRedeemEntitlementWorkflowFromScope } from "../../modules/voucher/workflows/redeem-entitlement"
import { createRedeemPartialOperationFromScope } from "../../modules/voucher/workflows/redeem-partial-entitlement"
import {
  createExpireEntitlementOperationFromScope,
  createPreExpiryNotifierFromScope,
} from "../../modules/voucher/workflows/expire-entitlement"
import { createReissueLostCodeWorkflowFromScope } from "../../modules/voucher/workflows/reissue-lost-code"
import { createIssueRetentionWorkflowFromScope } from "../../modules/voucher/workflows/issue-retention"
import { createStripePaymentAuditWorkflowFromScope } from "../../workflows/payment/stripe-payment-audit"

const fakePool = { connect: async () => ({ query: async () => ({ rows: [] }), release: () => undefined }) }

function scope(bus: "missing" | "throws" | "no-emit" | "ok") {
  return {
    resolve: (key: string): unknown => {
      if (key === Modules.EVENT_BUS) {
        if (bus === "throws") throw new Error("AwilixResolutionError: eventBus")
        if (bus === "missing") return undefined
        if (bus === "no-emit") return {}
        return { emit: async () => undefined }
      }
      return fakePool
    },
  }
}

const FACTORIES: Array<[string, (s: ReturnType<typeof scope>) => unknown]> = [
  ["refund-entitlement", createRefundEntitlementOperationFromScope],
  ["redeem-entitlement", createRedeemEntitlementWorkflowFromScope],
  ["redeem-partial-entitlement", createRedeemPartialOperationFromScope],
  ["expire-entitlement", createExpireEntitlementOperationFromScope],
  ["expire-entitlement (pre-expiry)", createPreExpiryNotifierFromScope],
  ["reissue-lost-code", createReissueLostCodeWorkflowFromScope],
  ["issue-retention", createIssueRetentionWorkflowFromScope],
  ["stripe-payment-audit", createStripePaymentAuditWorkflowFromScope],
]

describe("Story 4.3 AC5 (KU-59.5) — fabryka producenta odmawia bez szyny zdarzeń", () => {
  for (const [name, factory] of FACTORIES) {
    for (const bus of ["throws", "missing", "no-emit"] as const) {
      it(`${name}: EVENT_BUS ${bus} ⇒ ${STATE_EVENT_PRODUCER_BUS_UNRESOLVED}`, () => {
        let caught: unknown
        try {
          factory(scope(bus))
        } catch (err) {
          caught = err
        }
        expect(caught).toBeDefined()
        expect((caught as { error_code?: string }).error_code).toBe(STATE_EVENT_PRODUCER_BUS_UNRESOLVED)
      })
    }
    it(`${name}: kontrola dodatnia — szyna rozwiązana ⇒ fabryka tworzy producenta`, () => {
      expect(factory(scope("ok"))).toBeDefined()
    })
  }

  it("resolveProducerEventBus zwraca szynę z emit()", () => {
    const bus = resolveProducerEventBus(scope("ok"), "t")
    expect(typeof bus.emit).toBe("function")
  })
})
