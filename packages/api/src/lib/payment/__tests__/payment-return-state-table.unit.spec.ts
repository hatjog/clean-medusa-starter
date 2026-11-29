/**
 * v1.17.0 Story 6.1 (FR-16, AD-67, AA-10, DW-15-390) — backend mirror of the
 * closed return-state table: recovery row for charged-without-order and the
 * buyer-mail content key equal to the page row key.
 */
import { describe, it, expect } from "@jest/globals"

import { handlePaymentChargeRead } from "../../../api/store/carts/[id]/payment-charge/route"
import {
  backendReturnRow,
  buyerMailDispositionFor,
  PAYMENT_RETURN_ROWS,
  PAYMENT_RETURN_STATE_TABLE,
} from "../payment-return-state-table"

function res() {
  const r: { statusCode: number; body: Record<string, unknown> | null; status: (c: number) => typeof r; json: (b: Record<string, unknown>) => typeof r } = {
    statusCode: 200,
    body: null,
    status: c => ((r.statusCode = c), r),
    json: b => ((r.body = b), r),
  }
  return r
}

function deps(orderExists: boolean, status: string) {
  return {
    readQuery: (async (_scope: unknown, sql: string) =>
      /order_cart/i.test(sql) ? (orderExists ? [{ order_id: "order_1" }] : []) : [{ payment_intent_id: "pi_1" }]) as never,
    retrievePaymentIntentStatus: async () => status,
  }
}

describe("Story 6.1 — payment return state table (backend mirror)", () => {
  it("has exactly the 4 FR-16 rows + never_started", () => {
    expect([...PAYMENT_RETURN_ROWS].sort()).toEqual(
      ["charged_without_order", "never_started", "not_charged", "success", "unfinished"].sort()
    )
  })

  it("charged without order ⇒ charged_without_order row in the recovery population deferred_issuance_trace", () => {
    expect(backendReturnRow("charged", false)).toBe("charged_without_order")
    expect(PAYMENT_RETURN_STATE_TABLE.charged_without_order.recovery_population).toBe("deferred_issuance_trace")
    expect(backendReturnRow("charged", true)).toBe("success")
    expect(backendReturnRow("not_charged", false)).toBeNull()
    expect(backendReturnRow("unknown", false)).toBeNull()
  })

  it("AA-10: buyer mail reads the SAME content key as the page row and is never declared sent", () => {
    const persisted = { row: "charged_without_order", content_key: "return_row_charged_without_order", dispatch: "deferred", reason: "money_path_brake_engaged" } as const
    const mail = buyerMailDispositionFor("charged_without_order", persisted)
    expect(buyerMailDispositionFor("charged_without_order")).toBeNull()
    expect(mail).toEqual({
      row: "charged_without_order",
      content_key: "return_row_charged_without_order",
      dispatch: "deferred",
      reason: "money_path_brake_engaged",
    })
    expect(buyerMailDispositionFor("not_charged")).toBeNull()
    expect(buyerMailDispositionFor(null)).toBeNull()
  })

  it("GET payment-charge: PI succeeded, no order ⇒ return_row + recovery_population + buyer_mail deferred", async () => {
    const r = res()
    await handlePaymentChargeRead({ params: { id: "cart_1" }, scope: {} } as never, r as never, deps(false, "succeeded"))
    expect(r.statusCode).toBe(200)
    expect(r.body).toMatchObject({
      charge: "charged",
      order_exists: false,
      return_row: "charged_without_order",
      recovery_population: "deferred_issuance_trace",
      buyer_mail: null, // brak scope/ledgera nie może fabrykować dyspozycji
    })
  })

  it("GET payment-charge: not charged ⇒ no return row, no mail declared", async () => {
    const r = res()
    await handlePaymentChargeRead({ params: { id: "cart_1" }, scope: {} } as never, r as never, deps(false, "requires_payment_method"))
    expect(r.body).toMatchObject({ charge: "not_charged", return_row: null, recovery_population: null, buyer_mail: null })
  })
})
