import { describe, expect, it, jest } from "@jest/globals"
import { handleStateOutboxSql, outboxEvents } from "../../../__tests__/helpers/state-event-outbox-fake"
import { EntitlementInstanceState } from "../models/entitlement"
import { PostgresRedeemEntitlementStore, RedeemEntitlementWorkflow } from "../workflows/redeem-entitlement"

/** Real production store/transaction adapter; SQL fake models COMMIT/ROLLBACK. */
function setup(failAppendAt?: number) {
  let state: EntitlementInstanceState = EntitlementInstanceState.ACTIVE
  let previous: EntitlementInstanceState = state
  let appendCount = 0
  const statements: string[] = []
  const row = {
    id: "ent_pg_auto_43", state,
    policy_snapshot: { transferability: "bearer", amount_minor: 25000, currency_code: "PLN" },
    order_id: "ord_pg_43", market_id: "bonbeauty", recipient_customer_id: null,
  }
  const client = {
    async query<T = Record<string, unknown>>(sql: string, params: ReadonlyArray<unknown> = []): Promise<{ rows: T[]; rowCount: number }> {
      const statement = sql.trim()
      statements.push(statement)
      if (statement === "BEGIN") previous = state
      if (statement === "ROLLBACK") state = previous
      if (statement.includes("INSERT INTO domain_event_outbox") && ++appendCount === failAppendAt) {
        throw new Error("OUTBOX_APPEND_FAILED")
      }
      const outbox = handleStateOutboxSql(client, sql, params)
      if (outbox) return outbox
      if (statement.startsWith("SELECT id, state, policy_snapshot")) {
        return { rows: [{ ...row, state }] as T[], rowCount: 1 }
      }
      if (statement.startsWith("UPDATE entitlement_instance")) {
        expect(params[1]).toBe(state)
        state = params[2] as EntitlementInstanceState
      }
      return { rows: [], rowCount: 1 }
    },
    release: jest.fn(),
  }
  const emit = jest.fn<(event: unknown) => Promise<void>>().mockResolvedValue(undefined)
  const workflow = new RedeemEntitlementWorkflow(new PostgresRedeemEntitlementStore({ connect: async () => client }), { emit })
  return { client, workflow, emit, statements, state: () => state }
}

describe("Story 4.3 R-8 — Postgres producer auto-redeem writes every envelope in business transaction", () => {
  it("persists both ordered transitions and redeemed envelope before COMMIT without bus emission", async () => {
    const h = setup()
    await h.workflow.redeem({ entitlement_id: "ent_pg_auto_43", booking_ref: "booking-pg-43", now: new Date("2026-11-28T10:00:00Z") })
    expect(h.state()).toBe(EntitlementInstanceState.REDEEMED_FULL)
    expect(outboxEvents(h.client).map((event) => event.event_type)).toEqual([
      "gp.entitlements.entitlement_state_changed.v1", "gp.entitlements.entitlement_state_changed.v1", "gp.entitlements.entitlement_redeemed.v1",
    ])
    expect(outboxEvents(h.client).map((event) => (event.payload as { to_state?: string }).to_state)).toEqual([
      "REDEMPTION_REQUESTED", "REDEEMED_FULL", undefined,
    ])
    const commit = h.statements.indexOf("COMMIT")
    expect(commit).toBeGreaterThan(0)
    expect(h.statements.flatMap((sql, index) => sql.includes("INSERT INTO domain_event_outbox") ? [index] : [])).toHaveLength(3)
    expect(h.statements.slice(commit + 1)).toEqual([])
    expect(h.emit).not.toHaveBeenCalled()
    expect(h.client.release).toHaveBeenCalledTimes(1)
  })

  it.each([1, 2, 3])("failed envelope append #%s rolls back state and every prior envelope", async (nth) => {
    const h = setup(nth)
    await expect(h.workflow.redeem({ entitlement_id: "ent_pg_auto_43", booking_ref: "booking-pg-43" })).rejects.toThrow("OUTBOX_APPEND_FAILED")
    expect(h.state()).toBe(EntitlementInstanceState.ACTIVE)
    expect(outboxEvents(h.client)).toEqual([])
    expect(h.statements).toContain("ROLLBACK")
    expect(h.statements).not.toContain("COMMIT")
    expect(h.emit).not.toHaveBeenCalled()
  })
})
