import path from "node:path"
import fs from "node:fs"
import vm from "node:vm"
import { createRequire } from "node:module"
import { transpileModule, ModuleKind } from "typescript"
import knex from "knex"
import { marketContextStorage } from "../../market-context"
import { _resetRlsPoolHook, installRlsPoolHook, RlsMarketContextRequiredError } from "../../rls-pool-hook"

const nativeRequire = createRequire(require.resolve("@medusajs/framework/utils"))
const utilsRoot = path.dirname(nativeRequire.resolve("@medusajs/utils"))
const { loadDatabaseConfig } = require(path.join(utilsRoot, "modules-sdk/load-module-database-config.js"))
const { InMemoryDistributedTransactionStorage } = require(path.join(
  path.dirname(require.resolve("@medusajs/workflow-engine-inmemory/package.json")), "dist/utils/workflow-orchestrator-storage.js"))

export function loadCoreConfig(installs: boolean, env: NodeJS.ProcessEnv = { GP_AUTH_IDENTITY_DATABASE_URL: "postgres://gp_auth_identity@h/db_test", GP_WORKFLOW_ENGINE_DATABASE_URL: "postgres://gp_workflow_engine@h/db_test" }) {
  const filename = path.resolve(process.cwd(), "medusa-config.ts")
  const source = transpileModule(fs.readFileSync(filename, "utf8"), { compilerOptions: { module: ModuleKind.CommonJS, esModuleInterop: true } }).outputText
  const module: any = { exports: {} }
  const guard = jest.fn(() => installs)
  vm.runInNewContext(source, { module, exports: module.exports, __dirname: process.cwd(),
    process: { env, argv: ["node", "medusa", "start"], cwd: () => process.cwd() }, require: (name: string) => {
      if (name === "@medusajs/framework/utils") return { loadEnv: jest.fn() }
      if (name === "@mercurjs/core/with-mercur") return { withMercur: (x: unknown) => x }
      if (name.includes("module-dedicated-pool-config")) return { dedicatedPoolsInstall: guard, assertCoreModulePools: require("../module-dedicated-pool-config").assertCoreModulePools }
      if (name.includes("translation-ff-config")) return { buildTranslationModuleConfig: () => [] }
      return require(name)
    } }, { filename })
  return { config: module.exports, guard }
}

describe("ADR-276 KU-79.12/13/15 — natywny silnik inmemory", () => {
  beforeEach(() => _resetRlsPoolHook())
  function pool(hooked: boolean) {
    const db = knex({ client: "pg" })
    const driver = { query: jest.fn((...args: any[]) => {
      const result = { rows: [] }; const cb = args.find(a => typeof a === "function")
      if (cb) { cb(null, result); return }
      return Promise.resolve(result)
    }) }
    db.client.acquireConnection = jest.fn(async () => driver as never)
    db.client.releaseConnection = jest.fn(async () => undefined)
    db.client.destroyRawConnection = jest.fn()
    if (hooked) installRlsPoolHook(db)
    return { db, driver }
  }
  it("wiąże jawny clientUrl, aplikację i wielkość puli; CLI migracji bez database", () => {
    const { config, guard } = loadCoreConfig(true, { GP_WORKFLOW_ENGINE_DATABASE_URL: "postgres://gp_workflow_engine@h/db_test", GP_AUTH_IDENTITY_DATABASE_URL: "postgres://gp_auth_identity@h/db_test", EXECUTION_CONTEXT: "medusa-cloud" })
    const module = config.modules.find((m: any) => m.key === "workflows")
    expect(module.resolve).toBe("@medusajs/medusa/workflow-engine-inmemory")
    const db = loadDatabaseConfig("workflows", module.options)
    expect(db.clientUrl).toBe("postgres://gp_workflow_engine@h/db_test")
    expect(db.pool).toEqual({ min: 0, max: 4 })
    expect(db.driverOptions.connection.application_name).toBe("gp-workflow-engine")
    const auth = config.modules.find((m: any) => m.key === "auth")
    expect(auth.resolve).toBe("@medusajs/medusa/auth")
    expect(auth.options.providers).toEqual([{ resolve: "@medusajs/medusa/auth-emailpass", id: "emailpass" }])
    expect(auth.options.database.driverOptions.connection.application_name).toBe("gp-auth-identity")
    const ownerAuth = loadCoreConfig(false).config.modules.find((m: any) => m.key === "auth")
    expect(ownerAuth.options).not.toHaveProperty("database")
    expect(ownerAuth.options.providers).toEqual(auth.options.providers)
    expect(guard).toHaveBeenCalled()
    expect(loadCoreConfig(false).config.modules.find((m: any) => m.key === "workflows").options).not.toHaveProperty("database")
  })
  it("cleaner natywny działa bez kontekstu na osobnej puli; mutant wspólnej puli odmawia", async () => {
    const shared = pool(true), dedicated = pool(false)
    const deleted: unknown[] = []
    const storage = new InMemoryDistributedTransactionStorage({ workflowExecutionService: { delete: async (filter: unknown) => {
      await dedicated.db.raw("delete from workflow_execution where retention_time is not null")
      deleted.push(filter)
    } }, logger: console })
    await storage.clearExpiredExecutions()
    expect(deleted).toEqual([expect.objectContaining({ retention_time: { $ne: null }, updated_at: { $lte: expect.anything() },
      state: { $in: ["done", "failed", "reverted"] } })])
    expect(dedicated.driver.query).toHaveBeenCalled()
    storage.workflowExecutionService_ = { delete: () => shared.db.raw("delete from workflow_execution") }
    await expect(storage.clearExpiredExecutions()).rejects.toBeInstanceOf(RlsMarketContextRequiredError)
  })
  it.each(["scheduleRetry", "scheduleTransactionTimeout"])("KU-79.13 mutant %s gubi ALS i odmawia acquire", async method => {
    const shared = pool(true)
    const storage = new InMemoryDistributedTransactionStorage({ workflowExecutionService: {}, logger: console })
    let complete!: (error: unknown) => void
    const finished = new Promise<unknown>(resolve => { complete = resolve })
    storage.setWorkflowOrchestratorService({ run: async () => {
      try { await shared.db.raw("select 1"); complete(undefined) }
      catch (error) { complete(error) }
    } })
    const tx = { modelId: "workflow_test", transactionId: "mutant_tx", getFlow: () => ({ metadata: {} }) }
    try {
      await marketContextStorage.run({ market_id: "market_a", instance_id: "gp-test" }, () =>
        marketContextStorage.exit(() => method === "scheduleRetry"
          ? storage[method](tx, { id: "step" }, Date.now(), 0.01)
          : storage[method](tx, Date.now(), 0.01)))
      expect(await finished).toBeInstanceOf(RlsMarketContextRequiredError)
      expect(shared.driver.query).not.toHaveBeenCalled()
    } finally { await storage.onApplicationShutdown() }
  })
  it.each(["scheduleRetry", "scheduleTransactionTimeout"])("%s dziedziczy rynek A w rzeczywistym timerze", async method => {
    const shared = pool(true)
    const seen: unknown[] = []
    const storage = new InMemoryDistributedTransactionStorage({ workflowExecutionService: {}, logger: console })
    let resolve!: () => void
    let reject!: (e: unknown) => void
    const finished = new Promise<void>((yes, no) => { resolve = yes; reject = no })
    storage.setWorkflowOrchestratorService({ run: async () => {
      try {
        seen.push(marketContextStorage.getStore()?.market_id)
        await shared.db.raw("select 1")
        resolve()
      } catch (e) { reject(e) }
    } })
    const tx = { modelId: "workflow_test", transactionId: "tx", getFlow: () => ({ metadata: {} }) }
    try {
      await marketContextStorage.run({ market_id: "market_a", instance_id: "gp-test" }, () =>
        method === "scheduleRetry" ? storage[method](tx, { id: "step" }, Date.now(), 0.01) : storage[method](tx, Date.now(), 0.01))
      await finished
      expect(seen).toEqual(["market_a"])
      await expect(shared.db.raw("select 1")).rejects.toBeInstanceOf(RlsMarketContextRequiredError)
    } finally { await storage.onApplicationShutdown() }
  })
})
