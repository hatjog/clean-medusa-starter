import adminCoreRolloutLoader from "../../../loaders/admin-core-rollout"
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
  return { path, headers, auth_context: actor ? { actor_id: actor, actor_type: "user" } : undefined,
    scope: { resolve: (key: string) => key === "gp_market_loader" ? { listActive: async () => ["bonbeauty", "mercur", "other"] } : undefined },
  } as never
}

function res() {
  const r: { statusCode?: number; body?: { code?: string }; status: (c: number) => typeof r; json: (b: unknown) => typeof r } = {
    status(c) { r.statusCode = c; return r },
    json(b) { r.body = b as { code?: string }; return r },
  }
  return r
}

describe("admin-core middleware (ADR-253 (a)/(b), KU-79.1/79.2)", () => {
  it.each([
    "http://host/admin/workflows-executions?limit=1", "http://host/admin%2Fworkflows-executions",
    "/admin//workflows-executions/id", "/admin%2fworkflows-executions%2fid",
    "http://host/admin/workflows-executions/..", "/admin/workflows-executions/%2e%2e",
  ])("r10: regular admin cannot pass %s with rollout disabled", async originalUrl => {
    const next = jest.fn(), response = res()
    await createAdminCoreMarketMiddleware({ isEnabled: () => false, resolveDb: () => fakeDb({}) })(
      { originalUrl, path: "/", auth_context: { actor_id: "user_1", actor_type: "user" } } as never,
      response as never, next)
    expect(response.statusCode).toBe(403)
    expect(response.body?.code).toBe("ADMIN_WORKFLOW_EXECUTIONS_FORBIDDEN")
    expect(next).not.toHaveBeenCalled()
  })
  it.each([false, true])("r10: absolute-form Express route verifies super-admin=%s", async superAdmin => {
    const express = require("express"), http = require("node:http"), app = express()
    const db = fakeDb(superAdmin ? { superAdmin: ["user_1"] } : {})
    app.use("/admin/*", (q, _s, n) => { q.auth_context = { actor_id: "user_1", actor_type: "user" }; n() })
    app.use("/admin/*", createAdminCoreMarketMiddleware({ isEnabled: () => false, resolveDb: () => db }))
    app.get("/admin/workflows-executions", (_q, s) => s.json({ executions: ["all-markets"] }))
    const server = app.listen(0, "127.0.0.1")
    try {
      await new Promise<void>(resolve => server.once("listening", resolve))
      const status = await new Promise<number>((resolve, reject) => {
        http.get({ host: "127.0.0.1", port: server.address().port, path: "http://host/admin/workflows-executions" }, response => {
          response.resume(); response.on("end", () => resolve(response.statusCode))
        }).on("error", reject)
      })
      expect(status).toBe(superAdmin ? 200 : 403)
      expect(db.calls.map(c => c.sql)).toEqual([ADMIN_SUPER_ADMIN_GRANT_SQL])
    } finally { await new Promise<void>(resolve => server.close(() => resolve())) }
  })
  it("r10: invalid route encoding is rejected before dispatch", async () => {
    const response = res(), next = jest.fn()
    await createAdminCoreMarketMiddleware({ isEnabled: () => false })(
      { originalUrl: "/admin/%ZZ" } as never, response as never, next)
    expect(response.statusCode).toBe(400)
    expect(next).not.toHaveBeenCalled()
  })
  it("rollout disabled leaves panel bootstrap and API keys unchanged", async () => {
    for (const actor_type of ["user", "api-key"]) {
      const next = jest.fn(); const db = fakeDb({})
      await createAdminCoreMarketMiddleware({ isEnabled: () => false, resolveDb: () => db })({
        originalUrl: "/admin/users/me", path: "/", headers: {},
        auth_context: { actor_id: "id", actor_type },
      } as never, res() as never, next)
      expect(next).toHaveBeenCalledTimes(1)
      expect(db.calls).toHaveLength(0)
    }
  })

  it("super admin cannot enter a nonexistent market", async () => {
    const next = jest.fn(); const r = res()
    await createAdminCoreMarketMiddleware({ isEnabled: () => true, resolveDb: () => fakeDb({ superAdmin: ["user_1"] }) })(
      req("/admin/products", { "x-gp-market-id": "zzz" }), r as never, next)
    expect(next).not.toHaveBeenCalled()
    expect(r.statusCode).toBe(403)
    expect(r.body?.code).toBe("ADMIN_MARKET_FORBIDDEN")
  })

  it.each(["/admin/operator/alerting?x=1", "/admin/recovery", "/admin/recovery/", "/admin/Recovery", "/ADMIN/OPERATOR/alerting"])("real Express use mount passes %s", async (path) => {
    const express = require("express")
    const http = require("node:http")
    const app = express()
    app.use("/admin/*", (q, _s, n) => { q.auth_context = { actor_id: "user_1", actor_type: "user" }; n() })
    app.use("/admin/*", createAdminCoreMarketMiddleware({ isEnabled: () => true, resolveDb: () => fakeDb({}) }))
    app.use((_q, s) => s.status(204).end())
    const server = app.listen(0, "127.0.0.1")
    try {
      await new Promise<void>((resolve) => server.once("listening", resolve))
      const status = await new Promise<number>((resolve, reject) => {
        http.get("http://127.0.0.1:" + server.address().port + path, (response) => {
          response.resume(); response.on("end", () => resolve(response.statusCode))
        }).on("error", reject)
      })
      expect(status).toBe(204)
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()))
    }
  })

  it.each([undefined, "0", "true", "yes", "", "1"])("production rollout environment %s is respected", async (value) => {
    const previous = process.env.GP_ADMIN_CORE_MARKET_CONTEXT_ENABLED
    try {
      if (value === undefined) delete process.env.GP_ADMIN_CORE_MARKET_CONTEXT_ENABLED
      else process.env.GP_ADMIN_CORE_MARKET_CONTEXT_ENABLED = value
      const next = jest.fn(); const r = res()
      await createAdminCoreMarketMiddleware({ resolveDb: () => fakeDb({}) })(req("/admin/users/me"), r as never, next)
      expect(next).toHaveBeenCalledTimes(value === "1" ? 0 : 1)
      expect(r.statusCode).toBe(value === "1" ? 400 : undefined)
    } finally {
      if (previous === undefined) delete process.env.GP_ADMIN_CORE_MARKET_CONTEXT_ENABLED
      else process.env.GP_ADMIN_CORE_MARKET_CONTEXT_ENABLED = previous
    }
  })

  it("is registered once on /admin/*", () => {
    const entries = buildAdminCoreRouteMiddlewares()
    expect(entries.filter(e => e.matcher === ADMIN_CORE_MATCHER)).toHaveLength(1)
    expect(entries[0].matcher).toBe(ADMIN_CORE_MATCHER)
  })

  it("KU-79.1: missing x-gp-market-id -> 400 with code, never 500", async () => {
    const db = fakeDb({})
    const r = res(); const next = jest.fn()
    await createAdminCoreMarketMiddleware({ isEnabled: () => true, resolveDb: () => db })(req("/admin/products"), r as never, next)
    expect(r.statusCode).toBe(400)
    expect(r.body?.code).toBe(ADMIN_CORE_ERROR_CODES.headerRequired)
    expect(next).not.toHaveBeenCalled()
    expect(db.calls).toHaveLength(0)
  })

  it("malformed header -> 400 ADMIN_MARKET_HEADER_INVALID", async () => {
    const r = res()
    await createAdminCoreMarketMiddleware({ isEnabled: () => true, resolveDb: () => fakeDb({}) })(req("/admin/products", { "x-gp-market-id": "X;drop" }), r as never, jest.fn())
    expect(r.statusCode).toBe(400)
    expect(r.body?.code).toBe(ADMIN_CORE_ERROR_CODES.headerInvalid)
  })

  it("KU-79.2: market not assigned to the actor -> 403 with code", async () => {
    const db = fakeDb({ market: [["user_1", "bonbeauty"]] })
    const r = res(); const next = jest.fn()
    await createAdminCoreMarketMiddleware({ isEnabled: () => true, resolveDb: () => db })(req("/admin/orders", { "x-gp-market-id": "other" }), r as never, next)
    expect(r.statusCode).toBe(403)
    expect(r.body?.code).toBe(ADMIN_CORE_ERROR_CODES.forbidden)
    expect(next).not.toHaveBeenCalled()
  })

  it("no database -> 403 (fail-closed)", async () => {
    const r = res()
    await createAdminCoreMarketMiddleware({ isEnabled: () => true, resolveDb: () => undefined })(req("/admin/orders", { "x-gp-market-id": "bonbeauty" }), r as never, jest.fn())
    expect(r.statusCode).toBe(403)
  })

  it("assigned market -> chain runs in that market context; reads use the fixed SQL only", async () => {
    const db = fakeDb({ market: [["user_1", "bonbeauty"]] })
    let seen: unknown
    const next = jest.fn(() => { seen = marketContextStorage.getStore()?.market_id })
    await createAdminCoreMarketMiddleware({ isEnabled: () => true, resolveDb: () => db })(req("/admin/orders", { "x-gp-market-id": "bonbeauty" }), res() as never, next)
    expect(next).toHaveBeenCalledTimes(1)
    expect(seen).toBe("bonbeauty")
    expect(db.calls.slice(0, 2).map((c) => c.sql)).toEqual([ADMIN_SUPER_ADMIN_GRANT_SQL, ADMIN_MARKET_GRANT_SQL])
  })

  it("super admin -> existing roster market, one grant read", async () => {
    const db = fakeDb({ superAdmin: ["user_1"] })
    const next = jest.fn()
    await createAdminCoreMarketMiddleware({ isEnabled: () => true, resolveDb: () => db })(req("/admin/orders", { "x-gp-market-id": "mercur" }), res() as never, next)
    expect(next).toHaveBeenCalledTimes(1)
    expect(db.calls).toHaveLength(1)
  })

  it.each(["/admin/operator/alerting", "/admin/recovery"])("class operator path %s is passed through", async (p) => {
    const next = jest.fn(); const r = res()
    await createAdminCoreMarketMiddleware({ isEnabled: () => true, resolveDb: () => fakeDb({}) })(req(p), r as never, next)
    expect(next).toHaveBeenCalledTimes(1)
    expect(r.statusCode).toBeUndefined()
  })

  it.each(["/admin/operator/alerting?x=1", "/admin/recovery"])("Express mount preserves operator path %s", async (originalUrl) => {
    const next = jest.fn(); const r = res()
    const request = { path: "/", url: "/?x=1", baseUrl: originalUrl.split("?")[0], originalUrl,
      headers: {}, auth_context: { actor_id: "user_1", actor_type: "user" } }
    await createAdminCoreMarketMiddleware({ isEnabled: () => true, resolveDb: () => fakeDb({}) })(request as never, r as never, next)
    expect(next).toHaveBeenCalledTimes(1)
    expect(r.statusCode).toBeUndefined()
  })

  it("unauthenticated request is left to the core router", async () => {
    const next = jest.fn()
    await createAdminCoreMarketMiddleware({ isEnabled: () => true, resolveDb: () => fakeDb({}) })(req("/admin/invites/accept", {}, ""), res() as never, next)
    expect(next).toHaveBeenCalledTimes(1)
  })
})


it("KU-277.2 real env one preserves the operator entry and never queries assignments", async () => {
  const previous = process.env.GP_ADMIN_CORE_MARKET_CONTEXT_ENABLED
  process.env.GP_ADMIN_CORE_MARKET_CONTEXT_ENABLED = "1"
  try {
    const db = fakeDb({}); const next = jest.fn()
    await createAdminCoreMarketMiddleware({ resolveDb: () => db })(req("/admin/recovery"), res() as never, next)
    expect(next).toHaveBeenCalledTimes(1)
    expect(db.calls).toHaveLength(0)
    const log = jest.spyOn(console, "info").mockImplementation(() => undefined)
    try {
      await adminCoreRolloutLoader()
      expect(log).toHaveBeenCalledWith("[boot] admin_core_rollout=on")
      delete process.env.GP_ADMIN_CORE_MARKET_CONTEXT_ENABLED
      await adminCoreRolloutLoader()
      expect(log).toHaveBeenCalledWith("[boot] admin_core_rollout=off")
    } finally { log.mockRestore() }
  } finally {
    if (previous === undefined) delete process.env.GP_ADMIN_CORE_MARKET_CONTEXT_ENABLED
    else process.env.GP_ADMIN_CORE_MARKET_CONTEXT_ENABLED = previous
  }
})
