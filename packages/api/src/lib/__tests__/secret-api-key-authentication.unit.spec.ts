import { createContainer, asValue } from "awilix"
import { authenticate } from "@medusajs/framework/http"
import { ContainerRegistrationKeys, Modules } from "@medusajs/framework/utils"
import { _resetRlsPoolHook, installRlsPoolHook, RlsMarketContextRequiredError } from "../rls-pool-hook"
import { registerSecretApiKeyAuthenticationAdapter } from "../secret-api-key-authentication"

const NativeApiKeyModuleService = require("@medusajs/api-key").default.service

describe("3.3 R5 native authenticate secret API key after hook installation", () => {
  let secret: any
  beforeAll(async () => { secret = await NativeApiKeyModuleService.generateSecretKey() })
  beforeEach(() => { _resetRlsPoolHook(); jest.spyOn(console, "error").mockImplementation(() => {}) })
  afterEach(() => jest.restoreAllMocks())

  async function run(options: { invalid?: boolean; revoked?: boolean; deleted?: boolean; publishable?: boolean;
    sql?: string; extraAcquire?: boolean; useAdapter?: boolean; basicEncoded?: boolean; prepareError?: boolean;
    nativeDbError?: boolean; hashError?: boolean; collisions?: boolean } = {}) {
    const statements: string[] = []
    const wire = { query: jest.fn(async (query: any) => {
      const text = typeof query === "string" ? query : query.text
      statements.push(text)
      if (text.startsWith("SELECT id, token, salt FROM api_key")) {
        expect(query.values).toEqual([secret.redacted])
        expect(text).toContain("type = 'secret'")
        expect(text).toContain("deleted_at IS NULL")
        expect(text).toContain("revoked_at IS NULL OR revoked_at > CURRENT_TIMESTAMP")
        if (options.nativeDbError) throw new Error("database unavailable")
        if (options.revoked || options.deleted || options.publishable) return { rows: [] }
        const rows = [{ id: "apk_test", token: secret.hashedToken, salt: options.hashError ? null : secret.salt }]
        if (options.collisions) rows.unshift({ id: "apk_wrong", token: "0".repeat(128), salt: secret.salt })
        return { rows }
      }
      return { rows: [] }
    }), end: jest.fn() }
    const client = { acquireConnection: async () => wire, releaseConnection: jest.fn(async (_connection: unknown) => {}), destroyRawConnection: jest.fn() }
    const db = { client, raw(sql: string, values: unknown[]) {
      if (options.prepareError) throw new Error("prepare failed")
      let i = 0
      const compiled = sql.replace(/\?/g, () => `$${++i}`)
      return { toSQL: () => ({ toNative: () => ({ sql: compiled }) }), then: (ok: any, fail: any) => (async () => {
        const c = await client.acquireConnection()
        try {
          if (options.extraAcquire) await client.acquireConnection()
          return await c.query({ text: options.sql ?? compiled, values })
        } finally { await client.releaseConnection(c) }
      })().then(ok, fail) }
    } }
    const scope = createContainer()
    const transaction = jest.fn(async () => { await client.acquireConnection(); throw new Error("native marketless transaction refused") })
    const nativeService = new NativeApiKeyModuleService({ baseRepository: { getFreshManager: () => ({}), transaction, serialize: (value: unknown) => value },
      apiKeyService: { list: async () => { await client.acquireConnection(); return [] } } }, {})
    const nativeAuthenticate = jest.spyOn(nativeService, "authenticate")
    scope.register({ [ContainerRegistrationKeys.PG_CONNECTION]: asValue(db),
      [Modules.API_KEY]: asValue(nativeService),
      [ContainerRegistrationKeys.CONFIG_MODULE]: asValue({ projectConfig: { http: { jwtSecret: "test-only" } } }) })
    installRlsPoolHook(db)
    if (options.useAdapter !== false) registerSecretApiKeyAuthenticationAdapter(nativeService, db)
    // Invalid token preserves redacted prefix/suffix to test the cryptographic check.
    const token = options.invalid ? secret.rawToken.slice(0, 8) + "0".repeat(53) + secret.rawToken.slice(-6) : secret.rawToken
    const basic = options.basicEncoded ? Buffer.from(`${token}:`).toString("base64") : token
    const req: any = { scope, headers: { authorization: `Basic ${basic}` } }
    const res: any = { statusCode: 200, status(code: number) { this.statusCode = code; return this }, json(body: unknown) { this.body = body } }
    const next = jest.fn()
    await authenticate("user", ["bearer", "session", "api-key"])(req, res, next)
    await expect(client.acquireConnection()).rejects.toBeInstanceOf(RlsMarketContextRequiredError)
    return { req, res, next, statements, client, nativeAuthenticate }
  }

  it.each([false, true])("valid native secret key authenticates with Basic encoded=%s", async basicEncoded => {
    const r = await run({ basicEncoded })
    expect(r.next).toHaveBeenCalledTimes(1)
    expect(r.req.auth_context).toMatchObject({ actor_id: "apk_test", actor_type: "api-key" })
    expect(r.nativeAuthenticate).not.toHaveBeenCalled()
    expect(r.statements).toContain("SET ROLE medusa_store")
    expect(r.statements).toContain("RESET ROLE")
    expect(r.client.destroyRawConnection).toHaveBeenCalled()
  })
  it.each([{ invalid: true }, { revoked: true }, { deleted: true }, { publishable: true }, { prepareError: true },
    { nativeDbError: true }, { hashError: true }, { extraAcquire: true }, { sql: "SELECT * FROM voucher" }])("rejects invalid/unavailable read %j", async options => {
    const r = await run(options)
    expect(r.res.statusCode).toBe(401)
    expect(r.next).not.toHaveBeenCalled()
    expect(r.req.auth_context).toBeUndefined()
    expect(r.statements).not.toContain("SELECT * FROM voucher")
  })
  it("redacted collision does not impersonate another key", async () => {
    expect((await run({ collisions: true })).req.auth_context.actor_id).toBe("apk_test")
  })
  it("mutant without the adapter refuses the valid key", async () => {
    const r = await run({ useAdapter: false })
    expect(r.res.statusCode).toBe(401)
    expect(r.next).not.toHaveBeenCalled()
    expect(r.nativeAuthenticate).toHaveBeenCalledTimes(1)
  })
  it("registration requires the native service and database and rejects changed binding", () => {
    const service = { authenticate: async () => false }
    const db: any = { raw: () => {} }
    expect(() => registerSecretApiKeyAuthenticationAdapter(null as any, db)).toThrow(/ADAPTER_INVALID/)
    expect(() => registerSecretApiKeyAuthenticationAdapter(service, {} as any)).toThrow(/ADAPTER_INVALID/)
    expect(registerSecretApiKeyAuthenticationAdapter(service, db)).toBe("registered")
    expect(registerSecretApiKeyAuthenticationAdapter(service, db)).toBe("already-registered")
    expect(() => registerSecretApiKeyAuthenticationAdapter(service, { raw: () => {} } as any)).toThrow(/ADAPTER_CONFLICT/)
    service.authenticate = async () => false
    expect(() => registerSecretApiKeyAuthenticationAdapter(service, db)).toThrow(/ADAPTER_CONFLICT/)
  })
})
