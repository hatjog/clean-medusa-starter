import { createAdminCoreMarketMiddleware } from "../admin-core"
import { ADMIN_SUPER_ADMIN_GRANT_SQL } from "../../../lib/rls-pool-hook"

describe("ADR-276 KU-79.14: workflow executions tylko super-admin", () => {
  it.each([false, true])("nie zależy od rollout rynku=%s", async enabled => {
    for (const path of ["/admin/workflows-executions", "/admin/workflows-executions/wf_1/run_1", "/ADMIN/WORKFLOWS-EXECUTIONS/"]) {
      for (const superAdmin of [false, true]) {
        const next = jest.fn()
        const res = { status: jest.fn().mockReturnThis(), json: jest.fn() }
        const raw = jest.fn((sql: string) => {
          expect(sql).toBe(ADMIN_SUPER_ADMIN_GRANT_SQL)
          const result = Promise.resolve({ rows: superAdmin ? [{ granted: 1 }] : [] }) as any
          result.toSQL = () => ({ toNative: () => ({ sql }) })
          return result
        })
        await createAdminCoreMarketMiddleware({ isEnabled: () => enabled, resolveDb: () => ({ raw }) as never })(
          { path: "/", originalUrl: `${path}?limit=10`, headers: {}, auth_context: { actor_id: "user_1", actor_type: "user" } } as never,
          res as never, next)
        if (superAdmin) {
          expect(next).toHaveBeenCalledTimes(1)
          expect(res.status).not.toHaveBeenCalled()
        } else {
          expect(next).not.toHaveBeenCalled()
          expect(res.status).toHaveBeenCalledWith(403)
          expect(res.json).toHaveBeenCalledWith(expect.objectContaining({ code: "ADMIN_WORKFLOW_EXECUTIONS_FORBIDDEN" }))
        }
        expect(raw).toHaveBeenCalledTimes(1)
      }
    }
  })

  it.each([undefined, { actor_id: "key", actor_type: "api-key" }])("brak aktora user nie daje dostępu: %j", async actor => {
    const next = jest.fn()
    const res = { status: jest.fn().mockReturnThis(), json: jest.fn() }
    await createAdminCoreMarketMiddleware({ isEnabled: () => false })(
      { originalUrl: "/admin/workflows-executions", auth_context: actor } as never, res as never, next)
    expect(next).not.toHaveBeenCalled()
    expect(res.status).toHaveBeenCalledWith(403)
  })

  it("błąd DB nie daje tokenu zastępczego ani dostępu", async () => {
    const next = jest.fn()
    const res = { status: jest.fn().mockReturnThis(), json: jest.fn() }
    await createAdminCoreMarketMiddleware({ isEnabled: () => false, resolveDb: () => ({ raw: () => { throw Error("offline") } }) as never })(
      { originalUrl: "/admin/workflows-executions", auth_context: { actor_id: "user_1", actor_type: "user" } } as never, res as never, next)
    expect(next).not.toHaveBeenCalled()
    expect(res.status).toHaveBeenCalledWith(403)
  })
})
