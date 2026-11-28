import { marketContextStorage } from "../../../lib/market-context"
import {
  ADMIN_MARKET_GRANT_SQL,
  ADMIN_SUPER_ADMIN_GRANT_SQL,
} from "../../../lib/rls-pool-hook"
import {
  ADMIN_CORE_ERROR_CODES,
  ADMIN_CORE_MATCHER,
  buildAdminCoreRouteMiddlewares,
  createAdminCoreMarketMiddleware,
} from "../admin-core"

type Grants = { superAdmin?: string[]; market?: Array<[string, string]> }

function fakeDb(grants: Grants) {
  const calls: Array<{ sql: string; bindings: unknown[] }> = []
  return {
    calls,
    raw(sql: string, bindings: unknown[] = []) {
      calls.push({ sql, bindings })
      let rows: unknown[] = []
      if (sql === ADMIN_SUPER_ADMIN_GRANT_SQL && grants.superAdmin?.includes(bindings[0] as string)) rows = [{ granted: 1 }]
      if (sql === ADMIN_MARKET_GRANT_SQL && grants.market?.some(([a, m]) => a === bindings[0] && m === bindings[1])) rows = [{ granted: 1 }]
      const p = Promise.resolve({ rows }) as Promise<unknown> & { toSQL: () => { toNative: () => { sql: string } } }
      p.toSQL = () => ({ toNative: () => ({ sql }) })
      return p
    },
  }
}

function req(path: string, headers: Record<string, string> = {}, actor = "user_1") {
  return { path, headers, auth_context: actor ? { actor_id: actor, actor_type: "user" } : undefined } as never
}

function res() {
  const r: { statusCode?: number; body?: { code?: string }; status: (c: number) => typeof r; json: (b: unknown) => typeof r } = {
    status(c) { r.statusCode = c; return r },
    json(b) { r.body = b as { code?: string }; return r },
  }
  return r
}

describe("admin-core middleware (ADR-253 (a)/(b), KU-79.1/79.2)", () => {
  it("is registered once on /admin/*", () => {
    const entries = buildAdminCoreRouteMiddlewares()
    expect(entries).toHaveLength(1)
    expect(entries[0].matcher).toBe(ADMIN_CORE_MATCHER)
  })

  it("KU-79.1: missing x-gp-market-id -> 400 with code, never 500", async () => {
    const db = fakeDb({})
    const r = res(); const next = jest.fn()
    await createAdminCoreMarketMiddleware({ resolveDb: () => db })(req("/admin/products"), r as never, next)
    expect(r.statusCode).toBe(400)
    expect(r.body?.code).toBe(ADMIN_CORE_ERROR_CODES.headerRequired)
    expect(next).not.toHaveBeenCalled()
    expect(db.calls).toHaveLength(0)
  })

  it("malformed header -> 400 ADMIN_MARKET_HEADER_INVALID", async () => {
    const r = res()
    await createAdminCoreMarketMiddleware({ resolveDb: () => fakeDb({}) })(req("/admin/products", { "x-gp-market-id": "X;drop" }), r as never, jest.fn())
    expect(r.statusCode).toBe(400)
    expect(r.body?.code).toBe(ADMIN_CORE_ERROR_CODES.headerInvalid)
  })

  it("KU-79.2: market not assigned to the actor -> 403 with code", async () => {
    const db = fakeDb({ market: [["user_1", "bonbeauty"]] })
    const r = res(); const next = jest.fn()
    await createAdminCoreMarketMiddleware({ resolveDb: () => db })(req("/admin/orders", { "x-gp-market-id": "other" }), r as never, next)
    expect(r.statusCode).toBe(403)
    expect(r.body?.code).toBe(ADMIN_CORE_ERROR_CODES.forbidden)
    expect(next).not.toHaveBeenCalled()
  })

  it("no database -> 403 (fail-closed)", async () => {
    const r = res()
    await createAdminCoreMarketMiddleware({ resolveDb: () => undefined })(req("/admin/orders", { "x-gp-market-id": "bonbeauty" }), r as never, jest.fn())
    expect(r.statusCode).toBe(403)
  })

  it("assigned market -> chain runs in that market context; reads use the fixed SQL only", async () => {
    const db = fakeDb({ market: [["user_1", "bonbeauty"]] })
    let seen: unknown
    const next = jest.fn(() => { seen = marketContextStorage.getStore()?.market_id })
    await createAdminCoreMarketMiddleware({ resolveDb: () => db })(req("/admin/orders", { "x-gp-market-id": "bonbeauty" }), res() as never, next)
    expect(next).toHaveBeenCalledTimes(1)
    expect(seen).toBe("bonbeauty")
    expect(db.calls.map((c) => c.sql)).toEqual([ADMIN_SUPER_ADMIN_GRANT_SQL, ADMIN_MARKET_GRANT_SQL])
  })

  it("super admin -> any market, one fixed read", async () => {
    const db = fakeDb({ superAdmin: ["user_1"] })
    const next = jest.fn()
    await createAdminCoreMarketMiddleware({ resolveDb: () => db })(req("/admin/orders", { "x-gp-market-id": "mercur" }), res() as never, next)
    expect(next).toHaveBeenCalledTimes(1)
    expect(db.calls).toHaveLength(1)
  })

  it.each(["/admin/operator/alerting", "/admin/recovery"])("class operator path %s is passed through", async (p) => {
    const next = jest.fn(); const r = res()
    await createAdminCoreMarketMiddleware({ resolveDb: () => fakeDb({}) })(req(p), r as never, next)
    expect(next).toHaveBeenCalledTimes(1)
    expect(r.statusCode).toBeUndefined()
  })

  it("unauthenticated request is left to the core router", async () => {
    const next = jest.fn()
    await createAdminCoreMarketMiddleware({ resolveDb: () => fakeDb({}) })(req("/admin/invites/accept", {}, ""), res() as never, next)
    expect(next).toHaveBeenCalledTimes(1)
  })
})
