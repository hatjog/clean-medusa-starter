import path from "node:path"
import { createContainer, asValue } from "awilix"
import { ContainerRegistrationKeys, FeatureFlag, Modules } from "@medusajs/framework/utils"
import { authDedicatedRbacMiddleware } from "../auth-dedicated-rbac"
import { _resetRlsPoolHook, installRlsPoolHook, RlsMarketContextRequiredError } from "../../../lib/rls-pool-hook"

const medusa = path.dirname(require.resolve("@medusajs/medusa/package.json"))
const native = (route: string, method = "POST") => require(path.join(medusa, `dist/api/auth/${route}/route.js`))[method]
describe("ADR-276 KU-79.9 — wszystkie natywne ścieżki JWT user", () => {
  const old = process.env.GP_AUTH_IDENTITY_DATABASE_URL
  beforeEach(() => {
    process.env.GP_AUTH_IDENTITY_DATABASE_URL = "postgres://gp_auth_identity@h/test"
    _resetRlsPoolHook()
    jest.spyOn(FeatureFlag, "isFeatureEnabled").mockReturnValue(true)
  })
  afterEach(() => {
    if (old === undefined) delete process.env.GP_AUTH_IDENTITY_DATABASE_URL
    else process.env.GP_AUTH_IDENTITY_DATABASE_URL = old
    jest.restoreAllMocks()
  })
  function harness(roleError = false, user = true) {
    const identity = { id: "auth_test", app_metadata: user ? { user_id: "verified_user" } : {}, provider_identities: [] }
    const success = async () => ({ success: true, authIdentity: identity })
    const auth = { authenticate: jest.fn(success), register: jest.fn(success), validateCallback: jest.fn(success),
      retrieveAuthIdentity: jest.fn(async () => identity) }
    const bindings: unknown[][] = []
    const driver = { query: jest.fn(async (query: any) => {
      if (typeof query === "string") return { rows: [] }
      if (roleError) throw new Error("role read failure")
      return { rows: [{ id: "role_user" }] }
    }) }
    const client = { acquireConnection: async () => driver, releaseConnection: jest.fn(async (_c: unknown) => {}), destroyRawConnection: jest.fn() }
    const db = { client, raw: (sql: string, params: unknown[]) => {
      bindings.push(params)
      const compiled = sql.replace("?", "$1")
      return { toSQL: () => ({ toNative: () => ({ sql: compiled }) }), then: (ok: any, fail: any) => (async () => {
        const c = await client.acquireConnection()
        try { return await c.query({ text: compiled, values: params }) }
        finally { await client.releaseConnection(c) }
      })().then(ok, fail) }
    } }
    const graph = jest.fn(async () => { await client.acquireConnection(); return { data: [] } })
    const root = createContainer()
    root.register({ [Modules.AUTH]: asValue(auth), [ContainerRegistrationKeys.PG_CONNECTION]: asValue(db),
      [ContainerRegistrationKeys.QUERY]: asValue({ graph }), [ContainerRegistrationKeys.CONFIG_MODULE]: asValue({
        projectConfig: { http: { jwtSecret: "test-only-secret", jwtExpiresIn: "1h" } } }) })
    installRlsPoolHook(db)
    return { root, auth, graph, client, bindings }
  }
  const cases = [
    ["[actor_type]/[auth_provider]", "POST", "/auth/user/emailpass"],
    ["[actor_type]/[auth_provider]", "GET", "/auth/user/emailpass"],
    ["[actor_type]/[auth_provider]", "POST", "/auth/%75ser/emailpass"],
    ["[actor_type]/[auth_provider]/register", "POST", "/auth/user/emailpass/register"],
    ["[actor_type]/[auth_provider]/callback", "GET", "/auth/user/oauth/callback"],
    ["[actor_type]/[auth_provider]/callback", "POST", "/auth/user/oauth/callback"],
    ["token/refresh", "POST", "/auth/token/refresh"],
    ["[actor_type]/[auth_provider]", "POST", "http://host/auth/user/emailpass"],
    ["[actor_type]/[auth_provider]", "POST", "http://host/auth%2Fuser/emailpass"],
    ["[actor_type]/[auth_provider]", "POST", "/auth//user/emailpass"],
    ["token/refresh", "POST", "http://host/auth/token/refresh"],
    ["token/refresh", "POST", "http://host/auth%2Ftoken%2Frefresh"],
  ]
  it.each(cases)("%s %s %s otrzymuje role zweryfikowanej tożsamości", async (route, method, url) => {
    const h = harness(), scope = h.root.createScope()
    const req: any = { originalUrl: url, scope, params: { actor_type: "user", auth_provider: "emailpass" },
      auth_context: { actor_type: "user", actor_id: "verified_user", auth_identity_id: "auth_test", auth_provider: "emailpass" },
      body: { user_id: "attacker" } }
    const verifiedContext = req.auth_context
    delete req.auth_context
    authDedicatedRbacMiddleware(req, {} as never, jest.fn())
    req.auth_context = verifiedContext // natywne authenticate wykonuje się później
    const res: any = { status: jest.fn().mockReturnThis(), json: jest.fn() }
    await native(route, method)(req, res)
    const token = res.json.mock.calls[0][0].token
    const claims = JSON.parse(Buffer.from(token.split(".")[1], "base64url").toString())
    expect(claims.actor_id).toBe("verified_user")
    expect(claims.app_metadata.roles).toEqual(["role_user"])
    expect(h.bindings).toEqual([["verified_user"]])
    expect(h.graph).not.toHaveBeenCalled()
    expect(h.root.resolve(Modules.AUTH)).toBe(h.auth)
    await expect(scope.resolve(ContainerRegistrationKeys.QUERY).graph({ entity: "user", fields: ["rbac_roles.id"], filters: { id: "verified_user" } })).rejects.toBeInstanceOf(RlsMarketContextRequiredError)
    await expect(h.client.acquireConnection()).rejects.toBeInstanceOf(RlsMarketContextRequiredError)
  })
  it.each(cases)("%s %s %s odmawia JWT po błędzie ról", async (route, method, url) => {
    const h = harness(true)
    const req: any = { originalUrl: url, scope: h.root.createScope(), params: { actor_type: "user", auth_provider: "emailpass" },
      auth_context: { actor_type: "user", auth_identity_id: "auth_test" } }
    const verifiedContext = req.auth_context
    delete req.auth_context
    authDedicatedRbacMiddleware(req, {} as never, jest.fn())
    req.auth_context = verifiedContext // natywne authenticate wykonuje się później
    const res: any = { status: jest.fn().mockReturnThis(), json: jest.fn() }
    await expect(native(route, method)(req, res)).rejects.toThrow("Unable to resolve authentication roles")
    expect(res.json).not.toHaveBeenCalled()
  })
  it("błędne kodowanie auth daje 400 przed modułem, nigdy 500", () => {
    const h = harness(), scope = h.root.createScope()
    const res: any = { status: jest.fn().mockReturnThis(), json: jest.fn() }, next = jest.fn()
    authDedicatedRbacMiddleware({ originalUrl: "/auth/user/email%ZZ", scope } as never, res, next)
    expect(res.status).toHaveBeenCalledWith(400)
    expect(res.json).toHaveBeenCalledWith(expect.objectContaining({ code: "AUTH_ROUTE_PATH_INVALID" }))
    expect(next).not.toHaveBeenCalled()
    expect(scope.resolve(Modules.AUTH)).toBe(h.auth)
  })
  it.each([false, true])("r10: real Express absolute-form login verifies roles, roleError=%s", async roleError => {
    const express = require("express"), http = require("node:http")
    const h = harness(roleError), app = express()
    app.use("/auth/*", (req, _res, next) => { req.scope = h.root.createScope(); req.body = {}; next() })
    app.use("/auth/*", authDedicatedRbacMiddleware)
    app.post("/auth/:actor_type/:auth_provider", (req, res, next) => Promise.resolve(native("[actor_type]/[auth_provider]")(req, res)).catch(next))
    app.use((error, _req, res, _next) => res.status(401).json({ message: error.message }))
    const server = app.listen(0, "127.0.0.1")
    try {
      await new Promise<void>(resolve => server.once("listening", resolve))
      const response = await new Promise<{ status: number; body: any }>((resolve, reject) => {
        const request = http.request({ hostname: "127.0.0.1", port: server.address().port, method: "POST",
          path: "http://host/auth/user/emailpass" }, res => {
          let body = ""; res.setEncoding("utf8"); res.on("data", chunk => { body += chunk })
          res.on("end", () => resolve({ status: res.statusCode, body: JSON.parse(body) }))
        })
        request.on("error", reject); request.end()
      })
      expect(response.status).toBe(roleError ? 401 : 200)
      if (roleError) expect(response.body).not.toHaveProperty("token")
      else {
        const claims = JSON.parse(Buffer.from(response.body.token.split(".")[1], "base64url").toString())
        expect(claims.app_metadata.roles).toEqual(["role_user"])
      }
      expect(h.bindings).toEqual([["verified_user"]])
      expect(h.graph).not.toHaveBeenCalled()
    } finally { await new Promise<void>(resolve => server.close(() => resolve())) }
  })
  it("register bez user_id nie próbuje odczytu ról", async () => {
    const h = harness(false, false), scope = h.root.createScope()
    authDedicatedRbacMiddleware({ originalUrl: "/auth/user/emailpass/register", scope } as never, {} as never, jest.fn())
    await scope.resolve(Modules.AUTH).register("emailpass", {})
    expect(h.bindings).toEqual([])
  })
  it.each(["seller", "customer"])("%s nie dostaje adaptera ról user", actor => {
    const h = harness(), scope = h.root.createScope()
    authDedicatedRbacMiddleware({ originalUrl: `/auth/${actor}/emailpass/register`, scope } as never, {} as never, jest.fn())
    expect(scope.resolve(Modules.AUTH)).toBe(h.auth)
    expect(h.bindings).toEqual([])
  })
})
