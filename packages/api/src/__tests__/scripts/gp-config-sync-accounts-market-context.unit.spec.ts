import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { ContainerRegistrationKeys, Modules } from "@medusajs/framework/utils"
import gpConfigSyncAccounts, { resetAuthIdentityCacheForTests } from "../../scripts/gp-config-sync-accounts"
import { marketContextStorage } from "../../lib/market-context"
import { GP_CORE_MODULE } from "../../modules/gp-core"

const originalEnv = { ...process.env }
const markets = ["bonbeauty", "testmarketb"]
const account = (email: string) => ({ email, password: "unit-fixture", display_name: email })

afterEach(() => {
  process.env = { ...originalEnv }
  resetAuthIdentityCacheForTests()
})

it("real accounts entrypoint only looks up and mutates the declared market in a mixed A/B accounts.yaml", async () => {
  const root = await mkdtemp(join(tmpdir(), "gp-accounts-context-"))
  process.env.GP_CONFIG_ROOT = root
  process.env.GP_INSTANCE_ID = "gp-test"
  process.env.GP_DRY_RUN = "false"
  delete process.env.GP_MARKET_ID
  const users = new Map<string, any>()
  const customers = new Map<string, any>()
  const identities = new Map<string, any>()
  const events: Array<{ kind: string; target: string; market: string | undefined }> = []
  const record = (kind: string, target: string) => events.push({ kind, target, market: marketContextStorage.getStore()?.market_id })
  const globalEmail = "instance-admin@fixture.invalid"
  const sharedEmail = "shared-customer@fixture.invalid"
  const emails = [globalEmail, ...markets.flatMap((market) => [
    `market-${market}@fixture.invalid`, `vendor-${market}@fixture.invalid`,
    `${market}::${sharedEmail}`, `${market}::only-${market}@fixture.invalid`,
  ])]
  for (const email of emails) identities.set(`auth:${email}`, { id: `auth:${email}`, app_metadata: {}, provider_identities: [{ provider: "emailpass", entity_id: email }] })
  const authService = {
    listAuthIdentities: async () => [...identities.values()],
    retrieveAuthIdentity: async (id: string) => identities.get(id),
    updateAuthIdentities: async (data: any) => identities.set(data.id, { ...identities.get(data.id), ...data }),
    createAuthIdentities: jest.fn(async () => { throw new Error("fixture identities already exist") }),
  }
  const userService = {
    listUsers: async ({ email }: { email: string }) => { record("user-lookup", email); return users.has(email) ? [users.get(email)] : [] },
    createUsers: async ([data]: any[]) => { record("user-create", data.email); const user = { ...data, id: `user:${data.email}` }; users.set(data.email, user); return [user] },
    updateUsers: async (data: any) => { record("user-update", data.id.slice(5)); return data },
  }
  const customerService = {
    listCustomers: async ({ email }: { email: string }) => { record("customer-lookup", email); return customers.has(email) ? [customers.get(email)] : [] },
    createCustomers: async ([data]: any[]) => { record("customer-create", data.email); const customer = { ...data, id: `customer:${data.email}` }; customers.set(data.email, customer); return [customer] },
    updateCustomers: async (id: string, data: any) => { record("customer-update", id.slice(9)); return data },
  }
  const coreService = {
    getMarketBySlug: async (_instance: string, market: string) => { record("market-lookup", market); return { id: market } },
    upsertUserMarketMembership: async (data: any) => record("market-membership", data.market_id),
    buildSeedVendorId: (_instance: string, vendor: string) => vendor,
    getVendor: async (vendor: string) => { record("vendor-lookup", vendor); return { id: vendor } },
    upsertUserVendorMembership: async (data: any) => record("vendor-membership", data.vendor_id),
    dispose: async () => undefined,
  }
  const sellerService = {
    list: async ({ handle }: { handle: string }) => { record("seller-lookup", handle); return [{ id: `seller:${handle}`, metadata: { gp: { market_id: handle.replace("vendor-", "") } } }] },
    upsertMembers: async ([data]: any[]) => { record("member-upsert", data.email); return [{ id: `member:${data.email}` }] },
    listSellerMembers: async (filters: any) => { record("seller-membership-lookup", filters.seller_id[0]); return [] },
    createSellerMembers: async ([data]: any[]) => { record("seller-membership-create", data.seller_id); return [{ id: "sm_fixture" }] },
  }
  const linkService = { create: async () => undefined }
  const services: Record<string, unknown> = {
    [Modules.USER]: userService, [Modules.AUTH]: authService, [Modules.CUSTOMER]: customerService,
    [ContainerRegistrationKeys.LINK]: linkService, [GP_CORE_MODULE]: coreService, seller: sellerService,
  }
  const container = { resolve: (key: string) => {
    if (!(key in services)) throw new Error(`unexpected service ${key}`)
    return services[key]
  } }
  try {
    await mkdir(join(root, "gp-test"))
    await writeFile(join(root, "gp-test", "accounts.yaml"), JSON.stringify({
      version: "1", instance_id: "gp-test", instance_accounts: [{ ...account(globalEmail), role: "instance_admin" }],
      market_accounts: markets.map((market) => ({ market_id: market, accounts: [{ ...account(`market-${market}@fixture.invalid`), role: "market_admin" }] })),
      vendor_accounts: markets.map((market) => ({ market_id: market, vendor_id: `vendor-${market}`, accounts: [{ ...account(`vendor-${market}@fixture.invalid`), role: "vendor_admin" }] })),
      customer_accounts: [
        { ...account(sharedEmail), first_name: "Shared", last_name: "Fixture", markets },
        ...markets.map((market) => ({ ...account(`only-${market}@fixture.invalid`), first_name: "Only", last_name: "Fixture", markets: [market] })),
      ],
    }))
    for (const market of markets) {
      const before = events.length
      await gpConfigSyncAccounts({ container, args: ["gp-test", market] } as never)
      const run = events.slice(before)
      expect(run.every((event) => event.market === market)).toBe(true)
      expect(run.filter((event) => event.kind === "market-lookup").map((event) => event.target)).toEqual([market])
      expect(run.filter((event) => event.kind === "vendor-lookup").map((event) => event.target)).toEqual([`vendor-${market}`])
      expect(run.filter((event) => event.kind === "customer-lookup").map((event) => event.target)).toEqual([`${market}::${sharedEmail}`, `${market}::only-${market}@fixture.invalid`])
      const foreign = markets.find((candidate) => candidate !== market)!
      expect(run.some((event) => event.target.includes(foreign))).toBe(false)
    }
    // The instance identity remains global and is reused on the second market run.
    expect(events.filter((event) => event.kind === "user-create" && event.target === globalEmail)).toHaveLength(1)
    expect(authService.createAuthIdentities).not.toHaveBeenCalled()
    expect(customers.size).toBe(4)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})
