import http from "node:http"
import express from "express"
import { createContainer, asValue } from "awilix"
import { ContainerRegistrationKeys, Modules, FeatureFlag } from "@medusajs/framework/utils"
import { adminCoreRoutes } from "../admin-core"
import { _resetRlsPoolHook, installRlsPoolHook, RlsMarketContextRequiredError } from "../../../lib/rls-pool-hook"

const AuthModuleService = require("@medusajs/auth").default.service
const Emailpass = require("@medusajs/auth-emailpass").default.services[0]
const { POST } = require(require("node:path").join(require("node:path").dirname(require.resolve("@medusajs/medusa/package.json")), "dist/api/auth/[actor_type]/[auth_provider]/route.js"))

// Real core handler + auth module + emailpass provider; only the pool driver is fake.
// The original ORM lookup attempts acquire as it does in the measured failing path.
describe("3.3 R2 native emailpass login after store installs the hook", () => {
  let passwordHash: string
  const provider = new Emailpass({ logger: console }, { hashConfig: { logN: 4, r: 8, p: 1 } })
  beforeAll(async () => { passwordHash = await provider.hashPassword("test-only-password") })
  beforeEach(() => _resetRlsPoolHook())
  afterEach(() => jest.restoreAllMocks())

  async function run(actor: string, useException = true, sentSql?: string, extraAcquire = false, rbac = false) {
    jest.spyOn(FeatureFlag, "isFeatureEnabled").mockImplementation((key: string) => key === "rbac" && rbac)
    const queries: string[] = []
    const driver = { query: jest.fn(async (sql: any) => {
      const text = typeof sql === "string" ? sql : sql.text
      queries.push(text)
      return { rows: [{ id: "authid_test", app_metadata: { [`${actor}_id`]: "actor_test" },
        provider_identities: [{ id: "provid_test", provider: "emailpass", entity_id: "test@example.invalid",
          provider_metadata: { password: passwordHash }, user_metadata: {} }] }] }
    }), end: jest.fn() }
    const client = { acquireConnection: async () => driver, releaseConnection: jest.fn(async (_c: any) => {}),
      destroyRawConnection: jest.fn() }
    const db = { client, raw: (sql: string, bindings: unknown[]) => {
      // Raw query compiles ? placeholders to the driver's $n form.
      let n = 0
      const compiled = sql.replace(/\?/g, () => `$${++n}`)
      return { toSQL: () => ({ toNative: () => ({ sql: compiled }) }), then: (ok: any, fail: any) => (async () => {
        const c = await client.acquireConnection()
        try {
          if (extraAcquire) await client.acquireConnection()
          return await c.query({ text: sentSql ?? compiled, values: bindings })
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
      if (route.matcher.startsWith("/auth/")) app.post(route.matcher, ...route.middlewares as any)
    }
    app.post("/auth/:actor_type/:auth_provider", (req, res, next) => POST(req, res).catch(next))
    app.use((err: any, _req: any, res: any, _next: any) => res.status(err.type === "unauthorized" ? 401 : 500).json({ error: err.message }))
    const server = app.listen(0, "127.0.0.1")
    await new Promise<void>(r => server.once("listening", r))
    const port = (server.address() as any).port
    const request = (path: string, body?: object) => new Promise<{ status: number; body: any }>((resolve, reject) => {
      const q = http.request({ hostname: "127.0.0.1", port, path, method: body ? "POST" : "GET", headers: { "content-type": "application/json" } }, s => {
        let data = ""; s.on("data", c => data += c); s.on("end", () => resolve({ status: s.statusCode!, body: JSON.parse(data) }))
      }); q.on("error", reject); q.end(body ? JSON.stringify(body) : undefined)
    })
    try {
      expect((await request("/store/regions")).status).toBe(200)
      const login = await request(`/auth/${actor}/emailpass`, { email: "test@example.invalid", password: "test-only-password" })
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
  it("R3 RBAC JWT enrichment is denied and swallowed by native generator (DW)", async () => {
    const h = await run("user", true, undefined, false, true)
    expect(h.graph).toHaveBeenCalledWith({ entity: "user", fields: ["rbac_roles.id"], filters: { id: "actor_test" } })
    await expect(h.graph.mock.results[0].value).rejects.toBeInstanceOf(RlsMarketContextRequiredError)
    expect(h.login.status).toBe(200)
    const payload = JSON.parse(Buffer.from(h.login.body.token.split(".")[1], "base64url").toString())
    expect(payload.actor_id).toBe("actor_test")
    expect(payload.app_metadata.roles).toBeUndefined()
    expect(h.client.destroyRawConnection).toHaveBeenCalled()
    expect(h.queries.filter(q => q === "RESET ROLE")).toHaveLength(1)
  })
})
