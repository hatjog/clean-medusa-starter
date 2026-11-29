import path from "node:path"
import fs from "node:fs"
import vm from "node:vm"
import { createRequire } from "node:module"
import knex from "knex"
import { ContainerRegistrationKeys, Modules } from "@medusajs/framework/utils"
import { marketContextStorage } from "../market-context"
import { _resetRlsPoolHook, installRlsPoolHook, RlsMarketContextRequiredError } from "../rls-pool-hook"

const medusaRoot = path.dirname(require.resolve("@medusajs/medusa/package.json"))
const mercurRoot = path.dirname(require.resolve("@mercurjs/core/package.json"))
const payoutRoute = require(path.join(mercurRoot, ".medusa/server/src/api/hooks/payout/route.js")).POST
const notifications = require(path.join(medusaRoot, "dist/subscribers/configurable-notifications.js")).default
const { RedisDistributedTransactionStorage } = require(path.join(
  path.dirname(require.resolve("@medusajs/workflow-engine-redis/package.json")),
  "dist/utils/workflow-orchestrator-storage.js"
))

// Characterization of the unresolved part of R5, not a claim of working carriers.
// Native core code is exercised with the enforcing hook; only the PG driver is fake.
describe("3.3 R5 evidence for pending core dispositions", () => {
  beforeEach(() => _resetRlsPoolHook())
  function harness() {
    const db = knex({ client: "pg" })
    const driver = { query: jest.fn((...args: unknown[]) => {
      const result = { rows: [] }
      const callback = args.find(arg => typeof arg === "function") as ((err: null, result: unknown) => void) | undefined
      if (callback) { callback(null, result); return }
      return Promise.resolve(result)
    }), end: jest.fn() }
    db.client.acquireConnection = jest.fn(async () => driver as never)
    db.client.releaseConnection = jest.fn(async () => undefined)
    db.client.destroyRawConnection = jest.fn()
    installRlsPoolHook(db)
    return { db, driver }
  }
  const inMarket = <T>(work: () => T): T => marketContextStorage.run(
    { market_id: "bonbeauty", instance_id: "gp-test" }, work
  )

  it("payout HTTP ingress emits an unscoped Redis event without acquiring PG", async () => {
    const h = harness()
    const emit = jest.fn(async () => undefined)
    const req = { body: { id: "evt_test" }, rawBody: Buffer.from("test"), headers: {},
      scope: { resolve: (key: string) => {
        expect(key).toBe(Modules.EVENT_BUS)
        return { emit }
      } } }
    const res = { sendStatus: jest.fn(), status: jest.fn().mockReturnThis(), send: jest.fn() }
    await payoutRoute(req, res)
    expect(res.sendStatus).toHaveBeenCalledWith(200)
    expect(emit.mock.calls[0]).toEqual([
      { name: "payout.webhook_received", data: { data: req.body, rawData: req.rawBody, headers: {} } },
      { delay: 5000, attempts: 3 },
    ])
    expect(h.driver.query).not.toHaveBeenCalled()
    expect(marketContextStorage.getStore()).toBeUndefined()
    // A PG-based bus would fail; HTTP 200 alone proves no subscriber carrier.
    req.scope.resolve = () => ({ emit: async () => h.db.raw("select 1") }) as never
    await payoutRoute(req, res)
    expect(res.status).toHaveBeenCalledWith(400)
  })

  it("native notifications catch and log an acquire denial without an event market carrier", async () => {
    const h = harness()
    const error = jest.fn()
    const createNotifications = jest.fn(async () => h.db.raw("select 1"))
    const container = { resolve: (key: string) => key === ContainerRegistrationKeys.LOGGER
      ? { error } : { createNotifications } }
    const input = { event: { name: "order.created", data: { order: { id: "order_test", email: "test@example.invalid" } } }, container }
    await notifications(input)
    expect(error).toHaveBeenCalledWith("Failed to send notification for order.created", expect.stringContaining("missing_market_context"))
    error.mockClear()
    await inMarket(() => notifications(input))
    expect(error).not.toHaveBeenCalled()
    expect(createNotifications).toHaveBeenCalledTimes(2)
    await expect(h.db.raw("select 1")).rejects.toBeInstanceOf(RlsMarketContextRequiredError)
  })

  it("Redis workflow engine also deletes PG workflow_execution rows on the shared service", async () => {
    const h = harness()
    // Do not construct BullMQ queues or connect Redis in a unit test.
    const storage = Object.create(RedisDistributedTransactionStorage.prototype)
    storage.workflowExecutionService_ = { delete: jest.fn(async () => h.db.raw("delete from workflow_execution where run_id = ?", ["run_test"])) }
    const input = { flow: { runId: "run_test" } }
    await expect(storage.deleteFromDb(input)).rejects.toBeInstanceOf(RlsMarketContextRequiredError)
    await inMarket(() => storage.deleteFromDb(input))
    expect(storage.workflowExecutionService_.delete).toHaveBeenLastCalledWith([{ run_id: "run_test" }])
    expect(h.driver.query).toHaveBeenCalled()
    await expect(h.db.raw("select 1")).rejects.toBeInstanceOf(RlsMarketContextRequiredError)
  })

  it("native internal module loader reuses PG_CONNECTION rather than an unhooked pool", async () => {
    const h = harness()
    const nativeRequire = createRequire(require.resolve("@medusajs/framework/utils"))
    const root = path.dirname(nativeRequire.resolve("@medusajs/utils"))
    const filename = path.join(root, "modules-sdk/loaders/mikro-orm-connection-loader.js")
    const exports: any = {}
    const create = jest.fn(async (database: any) => {
      expect(database.connection).toBe(h.db)
      return { em: { fork: () => ({ db: database.connection }) } }
    })
    // Exercise the installed native loader; substitute ORM initialization only.
    vm.runInNewContext(fs.readFileSync(filename, "utf8"), { exports, require: (name: string) => {
      if (name === "../../dal") return { mikroOrmCreateConnection: create }
      if (name === "../load-module-database-config") return { loadDatabaseConfig: () => ({}) }
      return createRequire(filename)(name)
    } }, { filename })
    let registered: any
    await exports.mikroOrmConnectionLoader({ moduleName: "workflow_engine",
      container: { resolve: (key: string) => {
        expect(key).toBe(ContainerRegistrationKeys.PG_CONNECTION); return h.db
      }, register: (value: any) => { registered = value } },
      options: {}, moduleDeclaration: { scope: "internal" }, entities: [], pathToMigrations: "unused" })
    expect(create).toHaveBeenCalledTimes(1)
    expect(registered.manager.resolve().db).toBe(h.db)
    await expect(registered.manager.resolve().db.raw("select 1")).rejects.toBeInstanceOf(RlsMarketContextRequiredError)
  })
})
