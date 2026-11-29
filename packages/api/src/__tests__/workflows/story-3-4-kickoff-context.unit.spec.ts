import { marketContextStorage } from "../../lib/market-context"
import { currentRlsHookState, runInOperatorContext } from "../../lib/rls-pool-hook"
import { triggerT30Kickoff } from "../../workflows/operator/trigger-t30-kickoff"
import { operatorAuthMiddleware, type OperatorAuthContext } from "../../middlewares/with-operator-auth"

const getLast = jest.fn(async () => null)
const append = jest.fn(async (_scope: unknown, record: unknown) => record)
const dispatch = jest.fn(async () => ({ triggered: 0 }))
jest.mock("../../lib/operator-kickoff-store", () => ({
  getLastOperatorT30Kickoff: (...args: unknown[]) => getLast(...(args as [])),
  appendOperatorT30Kickoff: (...args: unknown[]) => append(...(args as [unknown, unknown])),
}))
jest.mock("../../lib/t30-dispatch-service", () => ({
  dispatchT30Notifications: (...args: unknown[]) => dispatch(...(args as [])),
  isFixtureMode: () => false,
  resolveFlagFlipDate: () => ({ iso: "2026-11-28" }),
  T30DispatcherFixtureModeError: class extends Error {},
}))

describe("Story 3.4 R-1 kickoff before first persisted read", () => {
  beforeEach(() => { jest.clearAllMocks(); process.env.GP_INSTANCE_ID = "gp-test" })
  it.each(["bonbeauty", "testmarketb"])("explicit %s wraps persisted read, dispatch and write", async (market) => {
    const seen: unknown[] = []
    getLast.mockImplementation(async () => { seen.push(marketContextStorage.getStore()); return null })
    dispatch.mockImplementation(async () => { seen.push(marketContextStorage.getStore()); return { triggered: 0 } })
    append.mockImplementation(async (_s, row) => { seen.push(marketContextStorage.getStore()); return row })
    await triggerT30Kickoff({ triggered_by: "user_admin", scope: { resolve: jest.fn() }, market_id: market } as any)
    expect(seen).toHaveLength(3)
    expect(seen.every((s: any) => s?.market_id === market)).toBe(true)
  })
  it("database path without market or verified operator refuses before read", async () => {
    await expect(triggerT30Kickoff({ triggered_by: "user_admin", scope: { resolve: jest.fn() } })).rejects.toMatchObject({ error_code: "GP_WORKFLOW_MARKET_CONTEXT_DENIED" })
    expect(getLast).not.toHaveBeenCalled()
  })
  it("ADR-268 verified operator carrier keeps the global kickoff scoped and audited", async () => {
    const req: Record<string, any> = {
      auth_context: { actor_id: "user_admin", actor_type: "user" },
      scope: { resolve: () => ({ info: jest.fn() }) }, method: "POST", path: "/admin/operator/kickoff",
    }
    await operatorAuthMiddleware(req as never, { status: jest.fn().mockReturnThis(), json: jest.fn() } as never, jest.fn())
    const audit = jest.fn()
    const states: unknown[] = []
    getLast.mockImplementation(async () => { states.push(currentRlsHookState()); return null })
    await runInOperatorContext({ operatorAuth: req.operatorAuth as OperatorAuthContext, route: "POST /admin/operator/kickoff", instanceId: "gp-test", audit }, async () => {
      await triggerT30Kickoff({ triggered_by: "user_admin", scope: req.scope })
    })
    expect(states).toEqual(["operator_context"])
    expect(audit).toHaveBeenCalledTimes(1)
    expect(currentRlsHookState()).toBeNull()
  })
})
