import { createContainer, asValue } from "awilix"
import { ContainerRegistrationKeys, Modules, FeatureFlag } from "@medusajs/framework/utils"
import { authIdentityLookupMiddleware } from "../admin-core"
import { _resetRlsPoolHook, installRlsPoolHook, RlsMarketContextRequiredError } from "../../../lib/rls-pool-hook"

describe("login role adapter scope", () => {
  beforeEach(() => {
    _resetRlsPoolHook()
    jest.spyOn(FeatureFlag, "isFeatureEnabled").mockReturnValue(true)
  })
  afterEach(() => jest.restoreAllMocks())

  function harness() {
    const bindings: unknown[][] = []
    const driver = { query: jest.fn(async (_sql: unknown) => ({ rows: [{ id: "role_actor" }] })) }
    const client = { acquireConnection: async () => driver, releaseConnection: jest.fn(async (_c: unknown) => {}), destroyRawConnection: jest.fn() }
    const db = { client, raw(sql: string, params: unknown[]) {
      bindings.push(params)
      const compiled = sql.replace("?", "$1")
      return { toSQL: () => ({ toNative: () => ({ sql: compiled }) }),
        then: (ok: any, fail: any) => (async () => {
          const c = await client.acquireConnection()
          try { return await c.query({ text: compiled, values: params }) }
          finally { await client.releaseConnection(c) }
        })().then(ok, fail) }
    } }
    const auth = { getAuthIdentityProviderService: () => ({}), authenticate: jest.fn(async () => ({
      success: true, authIdentity: { app_metadata: { user_id: "verified_actor" } },
    })) }
    const graph = jest.fn(async (..._args: unknown[]) => {
      await client.acquireConnection()
      return { data: [] }
    })
    const root = createContainer()
    root.register({ [Modules.AUTH]: asValue(auth), [ContainerRegistrationKeys.PG_CONNECTION]: asValue(db),
      [ContainerRegistrationKeys.QUERY]: asValue({ graph }) })
    installRlsPoolHook(db)
    return { db, bindings, auth, graph, root, client }
  }

  async function login(h: ReturnType<typeof harness>) {
    const scope = h.root.createScope()
    authIdentityLookupMiddleware({ scope, originalUrl: "/auth/user/emailpass" } as never, {} as never, jest.fn())
    await scope.resolve(Modules.AUTH).authenticate("emailpass", { body: { user_id: "attacker_supplied" } })
    return scope.resolve(ContainerRegistrationKeys.QUERY)
  }
  const exact = { entity: "user", fields: ["rbac_roles.id"], filters: { id: "verified_actor" } }

  it("uses identity metadata and leaves root and sibling scopes unchanged", async () => {
    const h = harness()
    const adapter = await login(h)
    expect(h.bindings).toEqual([["verified_actor"]])
    expect(await adapter.graph(exact)).toEqual({ data: [{ rbac_roles: [{ id: "role_actor" }] }] })
    expect(h.root.resolve(ContainerRegistrationKeys.QUERY).graph).toBe(h.graph)
    expect(h.root.resolve(Modules.AUTH)).toBe(h.auth)
    await expect(adapter.graph(exact)).rejects.toBeInstanceOf(RlsMarketContextRequiredError)
    await expect(h.root.createScope().resolve(ContainerRegistrationKeys.QUERY).graph(exact)).rejects.toBeInstanceOf(RlsMarketContextRequiredError)
  })
  it.each([
    [{ ...exact, filters: { id: "another_actor" } }],
    [{ ...exact, entity: "seller" }],
    [{ ...exact, fields: ["rbac_roles.*"] }],
    [{ ...exact, filters: { id: "verified_actor", deleted_at: null } }],
    [{ ...exact, pagination: { take: 100 } }],
    [exact, { throwIfKeyNotFound: true }],
  ])("never grants a marketless query outside exact JWT shape: %j", async (...args) => {
    const h = harness()
    const adapter = await login(h)
    await expect(adapter.graph(...args)).rejects.toBeInstanceOf(RlsMarketContextRequiredError)
    expect(await adapter.graph(exact)).toEqual({ data: [{ rbac_roles: [{ id: "role_actor" }] }] })
  })
})
