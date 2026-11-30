import { Modules } from "@medusajs/framework/utils"
import { installRlsPoolHook, _resetRlsPoolHook } from "../../rls-pool-hook"
import { marketContextStorage } from "../../market-context"

jest.mock("@medusajs/test-utils", () => ({ medusaIntegrationTestRunner: jest.fn() }))
jest.mock("../../framework-patch-guard", () => ({
  registerStoreKeyMarketContextHook: jest.fn(), resolveMedusaApiLoader: () => ({}),
}))
jest.mock("@mercurjs/core/workflows", () => ({ completeCartWithSplitOrdersWorkflow: Object.assign(jest.fn(), { hooks: { orderGroupCreated: jest.fn() } }) }))

const root = "../../../../../../integration-tests/"
const driver = { query: jest.fn(async () => ({ rows: [] })) }
let db: { client: { acquireConnection: () => Promise<typeof driver>; releaseConnection: (connection: unknown) => Promise<void> } }
const sentinel = "STORY83_FIRST_ACQUIRE_OK"
let config: any, factory: any
beforeAll(() => {
  require(root + "story-8-3-split-orders-reversal.pg.spec")
  config = require("@medusajs/test-utils").medusaIntegrationTestRunner.mock.calls[0][0]
  factory = require("../../framework-patch-guard").registerStoreKeyMarketContextHook.mock.calls[0][1]
})
const instance = process.env.GP_INSTANCE_ID
beforeEach(() => {
  process.env.GP_INSTANCE_ID = "gp-test"
  db = { client: { acquireConnection: jest.fn(async () => driver), releaseConnection: jest.fn(async (_connection: unknown) => {}) } }
  _resetRlsPoolHook(); installRlsPoolHook(db)
})
afterEach(() => {
  _resetRlsPoolHook()
  if (instance === undefined) delete process.env.GP_INSTANCE_ID
  else process.env.GP_INSTANCE_ID = instance
})
it("r10: real fixture 8.3 first createSalesChannels acquires under story83 context", async () => {
  const tests: Array<() => Promise<void>> = []
  const spies = [jest.spyOn(global, "beforeAll").mockImplementation(() => {}),
    jest.spyOn(global, "beforeEach").mockImplementation(() => {}),
    jest.spyOn(global, "afterAll").mockImplementation(() => {}),
    jest.spyOn(global, "it").mockImplementation(((_name: string, work: () => Promise<void>) => tests.push(work)) as any)]
  try {
    config.testSuite({ api: {}, dbConnection: {}, getContainer: () => ({ resolve: (key: string) => {
      expect(key).toBe(Modules.SALES_CHANNEL)
      return { createSalesChannels: async () => {
        const connection = await db.client.acquireConnection()
        expect(marketContextStorage.getStore()).toMatchObject({ market_id: "story83", instance_id: "gp-test" })
        await db.client.releaseConnection(connection)
        throw new Error(sentinel)
      } }
    } }) })
  } finally { spies.forEach(s => s.mockRestore()) }
  await expect(tests[0]()).rejects.toThrow(sentinel)
  expect(marketContextStorage.getStore()).toBeUndefined()
})
it("r10: fixture HTTP hook preserves original key verification within context", async () => {
  const next = jest.fn(), req = {}, res = {}
  const original = jest.fn(async (q, s, n) => {
    expect(q).toBe(req); expect(s).toBe(res)
    const connection = await db.client.acquireConnection()
    expect(marketContextStorage.getStore()).toMatchObject({ market_id: "story83", instance_id: "gp-test" })
    n(); await db.client.releaseConnection(connection)
  })
  await factory(original)(req, res, next)
  expect(original).toHaveBeenCalledTimes(1); expect(next).toHaveBeenCalledTimes(1)
  expect(marketContextStorage.getStore()).toBeUndefined()
})
