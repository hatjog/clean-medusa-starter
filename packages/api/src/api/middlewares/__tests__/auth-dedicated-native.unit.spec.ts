import { _resetRlsPoolHook, installRlsPoolHook, RlsMarketContextRequiredError } from "../../../lib/rls-pool-hook"

const AuthModuleService = require("@medusajs/auth").default.service
const Emailpass = require("@medusajs/auth-emailpass").default.services[0]

/** Natywny moduł i provider, DAL kontrolowany; żywy current_user mierzy osobna sonda. */
describe("ADR-276 KU-79.8 — natywne operacje auth bez adaptera tożsamości", () => {
  beforeEach(() => _resetRlsPoolHook())
  async function exercise(actor: string, sharedPoolMutant = false) {
    const sharedDriver = { query: jest.fn() }
    const shared = { client: { acquireConnection: async () => sharedDriver, releaseConnection: jest.fn(), destroyRawConnection: jest.fn() } }
    installRlsPoolHook(shared)
    const dedicated = { acquireConnection: jest.fn(async () => ({ query: jest.fn(async () => ({ rows: [] })) })) }
    let identity: any
    const create = jest.fn(async (data: any) => {
      await (sharedPoolMutant ? shared.client : dedicated).acquireConnection()
      identity = { ...data, id: "auth_test", app_metadata: {}, provider_identities: data.provider_identities.map((p: any) => ({ ...p, id: "provider_test" })) }
      return identity
    })
    const update = jest.fn(async (data: any) => {
      await (sharedPoolMutant ? shared.client : dedicated).acquireConnection()
      Object.assign(identity.provider_identities[0], data)
      return identity.provider_identities[0]
    })
    const provider = new Emailpass({ logger: console }, { hashConfig: { logN: 4, r: 8, p: 1 } })
    const auth = new AuthModuleService({
      authIdentityService: { list: async () => { await (sharedPoolMutant ? shared.client : dedicated).acquireConnection(); return identity ? [identity] : [] }, create },
      providerIdentityService: { update },
      authProviderService: {
        register: (_p: string, data: any, repo: any) => provider.register(data, repo),
        update: (_p: string, data: any, repo: any) => provider.update(data, repo),
        authenticate: (_p: string, data: any, repo: any) => provider.authenticate(data, repo),
      },
      baseRepository: { serialize: (x: unknown) => JSON.parse(JSON.stringify(x)) },
    }, {})
    const email = `${actor}@example.invalid`
    const registered = await auth.register("emailpass", { body: { email, password: "test-only-first" } })
    if (sharedPoolMutant) {
      expect(registered.success).toBe(false)
      expect(registered.error).toBeTruthy()
      expect(create).not.toHaveBeenCalled()
      expect(dedicated.acquireConnection).not.toHaveBeenCalled()
      expect(sharedDriver.query).not.toHaveBeenCalled()
      await expect(shared.client.acquireConnection()).rejects.toBeInstanceOf(RlsMarketContextRequiredError)
      return
    }
    expect(registered.success).toBe(true)
    expect(create).toHaveBeenCalledTimes(1)
    expect(registered.authIdentity.provider_identities[0].provider_metadata.password).toBeUndefined()
    expect((await auth.updateProvider("emailpass", { entity_id: email, password: "test-only-second" })).success).toBe(true)
    expect(update).toHaveBeenCalledTimes(1)
    expect((await auth.authenticate("emailpass", { body: { email, password: "test-only-first" } })).success).toBe(false)
    expect((await auth.authenticate("emailpass", { body: { email, password: "test-only-second" } })).success).toBe(true)
    expect(dedicated.acquireConnection).toHaveBeenCalled()
    expect(sharedDriver.query).not.toHaveBeenCalled()
    await expect(shared.client.acquireConnection()).rejects.toBeInstanceOf(RlsMarketContextRequiredError)
  }
  it.each(["customer", "seller", "user"])("%s register/update/authenticate na osobnej puli", actor => exercise(actor))
  it.each(["customer", "seller", "user"])("KU-79.8 mutant bez options.database: %s register odmawia przed SQL", actor => exercise(actor, true))
})
