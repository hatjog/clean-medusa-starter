import { container } from "@medusajs/framework"
import { asValue } from "awilix"
import { ContainerRegistrationKeys as Keys } from "@medusajs/framework/utils"
import { installRlsPoolHook, _resetRlsPoolHook } from "../../rls-pool-hook"
import { runInSystemMarketContext, _resetSystemMarketContextMetrics, getSystemMarketContextDenials } from "../../system-market-context"
import { runPerRosterMarket, runInSingleMarketContext } from "../../system-market-roster"
import { declareSystemMarketIntegrationRunner } from "../../system-market-hook-guard"

const origin = { surface: "workflow" as const, name: "r10-carrier" }
const logger = { error: jest.fn(), warn: jest.fn() }
const argv = process.argv, env = process.env
let previous: unknown
beforeAll(() => { previous = container.resolve(Keys.PG_CONNECTION, { allowUnregistered: true }) })
beforeEach(() => {
  process.env = { ...env, GP_INSTANCE_ID: "gp-test" }
  process.argv = [process.execPath, "/repo/node_modules/@medusajs/cli/cli.js", "exec"]
  _resetRlsPoolHook()
  _resetSystemMarketContextMetrics(); jest.clearAllMocks()
})
afterEach(() => {
  process.argv = argv; process.env = env; _resetRlsPoolHook()
  container.register(Keys.PG_CONNECTION, asValue(previous))
})
function pool(armed: boolean) {
  const db = { client: { acquireConnection: jest.fn(async () => ({ query: jest.fn(async () => ({ rows: [] })) })),
    releaseConnection: jest.fn(async () => {}) } }
  if (armed) installRlsPoolHook(db)
  container.register(Keys.PG_CONNECTION, asValue(db))
  return db
}
const invoke = (work: () => Promise<unknown>) => runInSystemMarketContext({ markets: ["story83"], origin }, work)
it.each(["start", "develop", "worker", "exec", "medusaIntegrationTestRunner"])("r10: %s refuses unarmed callback even with TEST_TYPE=unit", async mode => {
  process.argv[2] = mode; pool(false)
  const work = jest.fn(async () => 1)
  await expect(invoke(work)).rejects.toThrow("GP_RLS_HOOK_NOT_ARMED")
  expect(work).not.toHaveBeenCalled()
})
it("r10: delegated single/roster carriers refuse unarmed callbacks", async () => {
  pool(false)
  const work = jest.fn(async () => 1)
  await expect(runInSingleMarketContext("story83", origin, logger, work)).rejects.toThrow("GP_RLS_HOOK_NOT_ARMED")
  const scope = { resolve: () => ({ listActive: async () => ["story83"] }) }
  await expect(runPerRosterMarket(scope, origin, logger, work)).rejects.toThrow("GP_RLS_HOOK_NOT_ARMED")
  expect(work).not.toHaveBeenCalled()
})
it("r10: installed hook allows callback and fresh pool replacement refuses", async () => {
  const db = pool(true)
  await expect(invoke(async () => { await db.client.acquireConnection(); return 1 })).resolves.toEqual([1])
  pool(false)
  await expect(invoke(async () => 2)).rejects.toThrow("GP_RLS_HOOK_NOT_ARMED")
})
it("r10: no pool refuses; maintenance is explicitly outside installing modes", async () => {
  container.register(Keys.PG_CONNECTION, asValue(undefined))
  await expect(invoke(async () => 1)).rejects.toThrow("GP_RLS_HOOK_NOT_ARMED")
  process.argv[2] = "db:migrate:scripts"
  await expect(invoke(async () => 1)).resolves.toEqual([1])
})
it("r10: hook reset between roster iterations stops further callbacks", async () => {
  pool(true)
  const seen: string[] = []
  await expect(runInSystemMarketContext({ markets: ["a", "b"], origin }, async market => {
    seen.push(market); _resetRlsPoolHook()
  })).rejects.toThrow("GP_RLS_HOOK_NOT_ARMED")
  expect(seen).toEqual(["a"])
})
it("r10: unknown runtime refuses instead of assuming maintenance", async () => {
  process.argv = [process.execPath, "unknown.js"]
  delete process.env.TEST_TYPE
  await expect(invoke(async () => 1)).rejects.toThrow("GP_PROCESS_MODE_REFUSED")
})
it("r10: roster verifies its own pool and emits denial telemetry", async () => {
  pool(true)
  const scope = { resolve: () => ({ client: {} }) }
  const work = jest.fn(async () => 1)
  await expect(runPerRosterMarket(scope, origin, logger, work)).rejects.toMatchObject({ code: "GP_RLS_HOOK_NOT_ARMED", reason: "hook_not_armed" })
  expect(work).not.toHaveBeenCalled()
  expect(getSystemMarketContextDenials({ reason: "hook_not_armed" })).toBe(1)
  expect(logger.error).toHaveBeenCalledWith("system market context denied", expect.objectContaining({ reason: "hook_not_armed" }))
})
it("r10: native runner declaration also requires the fresh pool with Jest argv", async () => {
  process.argv = [process.execPath, "jest.js"]
  declareSystemMarketIntegrationRunner()
  pool(false)
  await expect(invoke(async () => 1)).rejects.toThrow("GP_RLS_HOOK_NOT_ARMED")
  pool(true)
  await expect(invoke(async () => 1)).resolves.toEqual([1])
})
