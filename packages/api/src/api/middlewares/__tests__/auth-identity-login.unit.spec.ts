import http from "node:http"
import express from "express"
import { createContainer, asValue } from "awilix"
import { ContainerRegistrationKeys, Modules, FeatureFlag } from "@medusajs/framework/utils"
import { adminCoreRoutes } from "../admin-core"
import { _resetRlsPoolHook, installRlsPoolHook, RlsMarketContextRequiredError } from "../../../lib/rls-pool-hook"

const AuthModuleService = require("@medusajs/auth").default.service
const Emailpass = require("@medusajs/auth-emailpass").default.services[0]
const { POST, GET } = require(require("node:path").join(require("node:path").dirname(require.resolve("@medusajs/medusa/package.json")), "dist/api/auth/[actor_type]/[auth_provider]/route.js"))

// Real core handler + auth module + emailpass provider; only the pool driver is fake.
// The original ORM lookup attempts acquire as it does in the measured failing path.
describe("3.3 R2 native emailpass login after store installs the hook", () => {
  let passwordHash: string
  const provider = new Emailpass({ logger: console }, { hashConfig: { logN: 4, r: 8, p: 1 } })
  beforeAll(async () => { passwordHash = await provider.hashPassword("test-only-password") })
  beforeEach(() => _resetRlsPoolHook())
  afterEach(() => jest.restoreAllMocks())

  async function run(actor: string, useException = true, sentSql?: string, extraAcquire = false, rbac = false,
    options: { roles?: string[]; roleSql?: string; roleAcquire?: boolean; roleError?: boolean; password?: string;
      roleResult?: unknown; rolePrepareError?: boolean; roleCompileError?: boolean; method?: "GET" | "POST" } = {}) {
    jest.spyOn(FeatureFlag, "isFeatureEnabled").mockImplementation((key: string) => key === "rbac" && rbac)
    const queries: string[] = []
    const driver = { query: jest.fn(async (sql: any) => {
      const text = typeof sql === "string" ? sql : sql.text
      queries.push(text)
      if (text.includes("user_rbac_role")) {
        if (options.roleError) throw new Error("role read failed")
        expect(sql.values).toEqual(["actor_test"])
        expect(text).toContain("WHERE u.id = $1")
        expect(text).toContain('u.deleted_at IS NULL AND l.deleted_at IS NULL AND r.deleted_at IS NULL')
        if ("roleResult" in options) return options.roleResult
        return { rows: (options.roles ?? ["role_test"]).map(id => ({ id })) }
      }
      return { rows: [{ id: "authid_test", app_metadata: { [`${actor}_id`]: "actor_test" },
        provider_identities: [{ id: "provid_test", provider: "emailpass", entity_id: "test@example.invalid",
          provider_metadata: { password: passwordHash }, user_metadata: {} }] }] }
    }), end: jest.fn() }
    const client = { acquireConnection: async () => driver, releaseConnection: jest.fn(async (_c: any) => {}),
      destroyRawConnection: jest.fn() }
    const db = { client, raw: (sql: string, bindings: unknown[]) => {
      if (sql.includes("user_rbac_role") && options.rolePrepareError) throw new Error("role prepare failed")
      // Raw query compiles ? placeholders to the driver's $n form.
      let n = 0
      const compiled = sql.replace(/\?/g, () => `$${++n}`)
      return { toSQL: () => {
        if (sql.includes("user_rbac_role") && options.roleCompileError) throw new Error("role compile failed")
        return { toNative: () => ({ sql: compiled }) }
      }, then: (ok: any, fail: any) => (async () => {
        const c = await client.acquireConnection()
        try {
          const roleRead = compiled.includes("user_rbac_role")
          if (extraAcquire || (roleRead && options.roleAcquire)) await client.acquireConnection()
          return await c.query({ text: (roleRead ? options.roleSql : undefined) ?? sentSql ?? compiled, values: bindings })
        } finally { await client.releaseConnection(c) }
      })().then(ok, fail) }
    } }
    const service = new AuthModuleService({ authIdentityService: { list: async () => {
      await client.acquireConnection(); return []
    } }, authProviderService: { authenticate: (_p: string, data: any, reader: any) => provider.authenticate(data, reader) },
      baseRepository: { serialize: (a: unknown) => a } }, {})
    const root = createContainer()
    const graph = jest.fn(async (_query: unknown) => { await client.acquireConnection(); return { data: [] } })
    root.register({ [Modules.AUTH]: asValue(service), [ContainerRegistrationKeys.PG_CONNECTION]: asValue(db),
      [ContainerRegistrationKeys.QUERY]: asValue({ graph }),
      [ContainerRegistrationKeys.CONFIG_MODULE]: asValue({ projectConfig: { http: { jwtSecret: "unit-test-only-secret", jwtExpiresIn: "1h" } } }) })
    const app = express(); app.use(express.json())
    app.use((req: any, _res, next) => { req.scope = root.createScope(); next() })
    app.get("/store/regions", (_req, res) => { installRlsPoolHook(db); res.json({ regions: [] }) })
    if (useException) for (const route of adminCoreRoutes.routes) {
      if (route.matcher.startsWith("/auth/")) {
        app.post(route.matcher, ...route.middlewares as any)
        if ((route.method as string[] | undefined)?.includes("GET")) app.get(route.matcher, ...route.middlewares as any)
      }
    }
    app.post("/auth/:actor_type/:auth_provider", (req, res, next) => POST(req, res).catch(next))
    app.get("/auth/:actor_type/:auth_provider", (req, res, next) => GET(req, res).catch(next))
    app.use((err: any, _req: any, res: any, _next: any) => res.status(err.type === "unauthorized" ? 401 : 500).json({ error: err.message }))
    const server = app.listen(0, "127.0.0.1")
    await new Promise<void>(r => server.once("listening", r))
    const port = (server.address() as any).port
    const request = (path: string, body?: object, method?: string) => new Promise<{ status: number; body: any }>((resolve, reject) => {
      const q = http.request({ hostname: "127.0.0.1", port, path, method: method ?? (body ? "POST" : "GET"), headers: { "content-type": "application/json", ...(body ? { "content-length": Buffer.byteLength(JSON.stringify(body)) } : {}) } }, s => {
        let data = ""; s.on("data", c => data += c); s.on("end", () => resolve({ status: s.statusCode!, body: JSON.parse(data) }))
      }); q.on("error", reject); q.end(body ? JSON.stringify(body) : undefined)
    })
    try {
      expect((await request("/store/regions")).status).toBe(200)
      const login = await request(`/auth/${actor}/emailpass`, { email: "test@example.invalid", password: options.password ?? "test-only-password" }, options.method)
      await expect(client.acquireConnection()).rejects.toBeInstanceOf(RlsMarketContextRequiredError)
      return { login, queries, client, graph }
    } finally { await new Promise<void>((r, reject) => server.close(e => e ? reject(e) : r())) }
  }

  it.each(["user", "seller"])("%s logs in through native route with installed hook", async actor => {
    const h = await run(actor)
    expect(h.login).toMatchObject({ status: 200 })
    expect(h.login.body.token).toEqual(expect.any(String))
    expect(h.queries).toContain("SET ROLE medusa_store")
    expect(h.queries).toContain("RESET ROLE")
    expect(h.queries.some(q => q.includes("user_rbac_role"))).toBe(false)
    expect(h.graph).not.toHaveBeenCalled()
  })
  it.each(["user", "seller"])("R5 native GET emailpass %s uses the same one-shot identity read", async actor => {
    const h = await run(actor, true, undefined, false, actor === "user", { method: "GET" })
    expect(h.login.status).toBe(200)
    const payload = JSON.parse(Buffer.from(h.login.body.token.split(".")[1], "base64url").toString())
    if (actor === "user") expect(payload.app_metadata.roles).toEqual(["role_test"])
    else expect(h.queries.some(q => q.includes("user_rbac_role"))).toBe(false)
    expect(h.graph).not.toHaveBeenCalled()
  })
  it("mutant without the exception returns 401 after store", async () => {
    expect((await run("user", false)).login.status).toBe(401)
  })
  it.each(["SELECT * FROM voucher", "SELECT * FROM auth_identity", "SELECT pg_sleep(10)"])("refuses nonfixed SQL %s", async sql => {
    const h = await run("user", true, sql)
    expect(h.login.status).toBe(401); expect(h.queries).not.toContain(sql)
    expect(h.client.destroyRawConnection).toHaveBeenCalled()
  })
  it("refuses a second connection inside the identity read", async () => {
    expect((await run("user", true, undefined, true)).login.status).toBe(401)
  })
  it("R4 native JWT preserves the authenticated user roles under the hook", async () => {
    const h = await run("user", true, undefined, false, true)
    expect(h.graph).not.toHaveBeenCalled()
    expect(h.login.status).toBe(200)
    const payload = JSON.parse(Buffer.from(h.login.body.token.split(".")[1], "base64url").toString())
    expect(payload.actor_id).toBe("actor_test")
    expect(payload.app_metadata.roles).toEqual(["role_test"])
    expect(h.client.destroyRawConnection).toHaveBeenCalled()
    expect(h.queries.filter(q => q === "RESET ROLE")).toHaveLength(2)
  })
  it("R4 user without roles gets an explicit empty role list", async () => {
    const h = await run("user", true, undefined, false, true, { roles: [] })
    expect(h.login.status).toBe(200)
    const payload = JSON.parse(Buffer.from(h.login.body.token.split(".")[1], "base64url").toString())
    expect(payload.app_metadata.roles).toEqual([])
  })
  it.each([
    { roleSql: "SELECT * FROM rbac_role" },
    { roleAcquire: true },
    { roleError: true },
    { rolePrepareError: true },
    { roleCompileError: true },
    { roleResult: undefined },
    { roleResult: {} },
    { roleResult: { rows: [null] } },
    { roleResult: { rows: [{}] } },
    { roleResult: { rows: [{ id: null }] } },
    { roleResult: { rows: [{ id: 42 }] } },
  ])("R4 role read failure cannot issue a roleless JWT: %j", async options => {
    const h = await run("user", true, undefined, false, true, options)
    expect(h.login.status).toBe(401)
    expect(h.login.body.token).toBeUndefined()
    expect(h.graph).not.toHaveBeenCalled()
  })
  it("R4 wrong password never reads roles", async () => {
    const h = await run("user", true, undefined, false, true, { password: "wrong-password" })
    expect(h.login.status).toBe(401)
    expect(h.queries.some(q => q.includes("user_rbac_role"))).toBe(false)
  })
  it("R4 seller cannot read admin user role assignments", async () => {
    const h = await run("seller", true, undefined, false, true)
    expect(h.login.status).toBe(200)
    expect(h.queries.some(q => q.includes("user_rbac_role"))).toBe(false)
  })
})
