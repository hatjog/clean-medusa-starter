import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import Module from "node:module"
import { execFileSync } from "node:child_process"
import { ContainerRegistrationKeys as Keys } from "@medusajs/framework/utils"

const root = path.resolve(__dirname, "../../../../../..")

function loadRunner(mutant?: string) {
  mutant = mutant ?? process.env.GP_RUNNER_TEST_MUTANT
  const original = require.resolve("@medusajs/test-utils/dist/medusa-test-runner")
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), "gp-r9-runner-"))
  const target = path.join(temp, "dist/medusa-test-runner.js")
  fs.mkdirSync(path.dirname(target), { recursive: true })
  fs.copyFileSync(original, target)
  if (!fs.readFileSync(target, "utf8").includes("gp-core-boot@1")) {
    execFileSync("patch", ["--batch", "--fuzz=0", "-p1", "-i", path.join(root, "patches/@medusajs__test-utils@2.14.2.patch")], { cwd: temp })
  }
  let source = fs.readFileSync(target, "utf8").replaceAll("await import(", "require(")
  fs.rmSync(temp, { recursive: true, force: true })
  if (mutant === "migration-pool") source = source.replace('delete options.database;', '')
  if (mutant === "fixture-close") source = source.replace("this.gpSupport().destroyRunnerPools([...fixtureModulePools, fixturePool])", "Promise.resolve()")
  if (mutant === "runtime-ready") source = source.replace("await gp.ready(appContainer);", "")
  if (mutant === "module-shutdown") source = source.replace("else await this.loadedApplication?.onApplicationShutdown?.();", "")
  if (mutant === "reapply-overrides") source = source.replace("env: {} });", "env: this.env });")
  const order: string[] = []
  const pools: any[] = []
  const modulePools: any[] = []
  const config = { modules: { auth: { options: { database: { clientUrl: "auth-pool" }, keep: true } },
    workflows: { options: { database: { clientUrl: "workflow-pool" } } }, product: { options: { keep: true } } } }
  const makeContainer = (previous?: any): any => {
    const values = new Map(previous?.values ?? [[Keys.CONFIG_MODULE, config]])
    return { values, resolve: (key: string) => values.get(key), register: (entries: any) => {
      for (const [key, value] of Object.entries(entries)) values.set(key, value)
    }, dispose: async () => { order.push("dispose") } }
  }
  const container = makeContainer()
  let lastFixture: any
  let ready = false
  const support = {
    runnerModulePools: () => {
      const pool = { closed: false, destroy: async () => { pool.closed = true } }
      modulePools.push(pool); return [pool]
    },
    resetRunnerInstances: (clear: () => Promise<void>) => clear(),
    destroyRunnerPools: (values: any[]) => Promise.all([...new Set(values)].map(pool => pool.destroy())),
    finishRunnerCleanup: async (tasks: Array<() => Promise<unknown>>) => {
      const settled = await Promise.allSettled(tasks.map(task => Promise.resolve().then(task)))
      if (settled.some(result => result.status === "rejected")) throw new Error("GP_TEST_RUNNER_RESOURCE_CLEANUP_FAILED")
    },
    beginRunnerSession: jest.fn(async (c: any) => ({ ownedDatabase: c.dbName, restore: jest.fn(), cleanup: jest.fn() })),
    assertRunnerDatabase: jest.fn(() => { order.push("guard") }),
    createRunnerPool: () => {
      const pool: any = { id: pools.length, closed: false, destroy: async () => { pool.closed = true; order.push(`close:${pool.id}`) } }
      pools.push(pool); order.push(`pool:${pool.id}`); return pool
    },
    registerRunnerPhases: () => { order.push("register-phases") },
  }
  const owner = () => !config.modules.auth.options.database && !config.modules.workflows.options.database
  const deps = {
    migrateDatabase: async () => { order.push("migrate"); if (!owner()) throw new Error("permission denied: restricted module pool") },
    syncLinks: async () => { order.push("links"); if (!owner()) throw new Error("permission denied: restricted module pool") },
    clearInstances: async () => { order.push("clear") },
    configLoaderOverride: async () => {}, applyEnvVarsToProcess: () => {},
    startApp: async (options?: any) => {
      if (Object.keys(options?.env ?? {}).length) throw new Error("source overrides re-applied after rebasing")
      if (lastFixture && !lastFixture.closed) throw new Error("fixture owner pool still open")
      if (owner()) throw new Error("owner configuration leaked into runtime")
      const pool = container.resolve(Keys.PG_CONNECTION)
      order.push(`F3:${pool.id}`, `F4:${pool.id}`); ready = true
      return { container, port: 19000 + pool.id, shutdown: async () => { order.push(`shutdown:${pool.id}`); await pool.destroy(); ready = false } }
    },
  }
  const mocks: Record<string, any> = {
    "@medusajs/framework/awilix": { asValue: (v: any) => v },
    "@medusajs/framework/logger": { logger: { info() {}, error() {} } },
    "@medusajs/framework/migrations": { Migrator: class { async ensureMigrationsTable() { order.push("migration-table") } } },
    "@medusajs/framework/utils": { ContainerRegistrationKeys: Keys, createMedusaContainer: (_options: any, parent: any) => makeContainer(parent),
      getResolvedPlugins: async () => [], mergePluginModules() {} },
    "@medusajs/framework/config": { configManager: { config } },
    "@medusajs/framework": { container, MedusaAppLoader: class {
      scoped: any
      constructor(options: any) { this.scoped = options.container ?? container }
      async load() {
        const pool = this.scoped.resolve(Keys.PG_CONNECTION)
        order.push(`${owner() ? "fixture" : "runtime"}-modules:${pool.id}`)
        const stage = owner() ? "fixture" : "runtime"
        return { onApplicationShutdown: async () => { order.push(`${stage}-shutdown`) } }
      }
    } },
    "./database": { dbTestUtilFactory: () => ({ create: async () => {}, teardown: async () => { order.push("teardown") }, shutdown: async () => {} }),
      getDatabaseURL: () => "postgres://owner@localhost/gp_runner_test" },
    "./medusa-test-runner-utils": deps,
    "./medusa-test-runner-utils/wait-workflow-executions": { waitWorkflowExecutions: async () => {} },
    "ulid": { ulid: () => "unit" },
    "@medusajs/core-flows": { createDefaultsWorkflow: (scope: any) => ({ run: async () => {
      lastFixture = scope.resolve(Keys.PG_CONNECTION)
      if (!owner()) throw new Error("fixture used runtime config")
      order.push(`defaults:${lastFixture.id}`)
    } }) },
    "axios": { default: { CancelToken: { source: () => ({ token: "unit", cancel() {} }) }, create: () => ({}) } },
    "@medusajs/medusa/loaders/index": { __gpBootPhasesCallbacks: { ready: async () => {
      order.push("ready"); if (!ready) throw new Error("GP_RLS_HOOK_NOT_ARMED")
    } } },
  }
  const mod: any = new Module(original)
  mod.filename = original; mod.paths = (Module as any)._nodeModulePaths(path.dirname(original))
  const nativeRequire = mod.require.bind(mod)
  mod.require = (name: string) => Object.prototype.hasOwnProperty.call(mocks, name) ? mocks[name] : nativeRequire(name)
  mod._compile(source, original)
  const Runner = mod.exports.__gpMedusaTestRunner
  Runner.prototype.setupProcessHandlers = () => {}
  const runner = new Runner({ cwd: root, dbName: "gp_runner_test" })
  runner.gpSession = { ownedDatabase: runner.dbName, restore: jest.fn(), cleanup: jest.fn() }
  runner.gpSupport = () => support
  return { runner, exports: mod.exports, config, order, pools, modulePools, deps, setReady: (v: boolean) => { ready = v } }
}

describe("ADR-276 R2(f) — natywny test-utils, dwa przypadki", () => {
  it("migracje i linki używają owner config, runtime wraca do dedykowanych pul", async () => {
    const h = loadRunner(); const modules = h.config.modules
    const defaults = new h.runner.constructor({ cwd: root })
    expect(defaults.dbName).toMatch(/_test$/)
    await h.runner.setupApplication()
    expect(h.config.modules).toBe(modules)
    expect(h.config.modules.auth.options.database.clientUrl).toBe("auth-pool")
    expect(h.order).toEqual(expect.arrayContaining(["migrate", "links", "F3:2", "F4:2", "ready"]))
    expect(h.pools[0]).not.toBe(h.pools[2]) // DDL/teardown nigdy na puli runtime
    expect(h.pools[1].closed).toBe(true)
    expect(h.order.indexOf("close:1")).toBeLessThan(h.order.indexOf("F4:2"))
  })
  it("drugi przypadek zamyka runtime i owner fixture, czyści instancje, awaituje nowe F3/F4", async () => {
    const h = loadRunner()
    await h.runner.setupApplication(); await h.runner.beforeEach()
    await h.runner.beforeEach()
    expect(h.pools).toHaveLength(5)
    expect(h.pools[2].closed).toBe(true)
    expect(h.pools[3].closed).toBe(true)
    expect(h.pools[4].closed).toBe(false)
    const defaults = h.order.indexOf("defaults:3")
    expect(defaults).toBeGreaterThan(h.order.indexOf("shutdown:2"))
    expect(h.order.indexOf("close:3")).toBeGreaterThan(defaults)
    expect(h.order.indexOf("F4:4")).toBeGreaterThan(h.order.indexOf("close:3"))
    expect(h.order.filter(n => n === "ready")).toHaveLength(2)
    expect(h.order.filter(n => n === "register-phases")).toHaveLength(2)
    expect(h.order.slice(defaults)).toContain("clear")
  })
  it("mutant migracji na roli puli odmawia, przywraca config i zamyka pulę", async () => {
    const h = loadRunner("migration-pool"); const modules = h.config.modules
    await expect(h.runner.setupApplication()).rejects.toThrow("permission denied")
    expect(h.config.modules).toBe(modules)
    expect(h.pools[1].closed).toBe(true)
  })
  it("mutant pozostawionej puli owner fixture odmawia startu wykonania", async () => {
    const h = loadRunner("fixture-close")
    await h.runner.setupApplication(); await h.runner.beforeEach()
    await expect(h.runner.beforeEach()).rejects.toThrow("fixture owner pool still open")
  })
  it("mutant pominiętej kontroli ready nie daje dowodu sekwencji", async () => {
    const h = loadRunner("runtime-ready"); await h.runner.setupApplication()
    expect(h.order).not.toContain("ready")
  })
  it("odmowa strażnika bazy poprzedza tworzenie bazy i migracje", async () => {
    const h = loadRunner()
    h.runner.gpSupport().assertRunnerDatabase.mockImplementation(() => { throw new Error("TEST_DB_URL_NOT_TEST") })
    await expect(h.runner.setupApplication()).rejects.toThrow("TEST_DB_URL_NOT_TEST")
    expect(h.order).not.toContain("migrate")
    expect(h.pools).toHaveLength(0)
  })
  it("odrzucenie migracji nie zostawia owner config w runtime", async () => {
    const h = loadRunner(); const modules = h.config.modules
    h.deps.migrateDatabase = async () => { throw new Error("migration failure") }
    await expect(h.runner.setupApplication()).rejects.toThrow("migration failure")
    expect(h.config.modules).toBe(modules)
  })
  it("błąd startu runtime zamyka nową pulę i usuwa instancje", async () => {
    const h = loadRunner()
    h.deps.startApp = async () => { throw new Error("startup failed") }
    await expect(h.runner.setupApplication()).rejects.toThrow("startup failed")
    expect(h.pools[2].closed).toBe(true)
    expect(h.order.indexOf("runtime-shutdown")).toBeGreaterThan(-1)
    expect(h.order.indexOf("runtime-shutdown")).toBeLessThan(h.order.lastIndexOf("close:2"))
    expect(h.order).toContain("clear")
    expect(h.modulePools.every(pool => pool.closed)).toBe(true)
  })
  it("cleanup bez dowodu utworzenia własnej bazy nie wywołuje DROP", async () => {
    const h = loadRunner(); const drop = jest.spyOn(h.runner.dbUtils, "shutdown")
    h.runner.gpSession = null
    await h.runner.cleanup()
    expect(drop).not.toHaveBeenCalled()
  })
  it("runtime nie nakłada ponownie caller.env z URL-em źródłowego core po rebasing", async () => {
    const h = loadRunner()
    h.runner.env = { GP_CORE_DATABASE_URL: "postgres://owner@localhost/gp_core_pg_test" }
    await expect(h.runner.setupApplication()).resolves.toBeUndefined()
    expect(h.order).toContain("ready")
  })
  it("brak potwierdzenia uzbrojenia odmawia przed ciałem testu i zamyka runtime", async () => {
    const h = loadRunner(); const start = h.deps.startApp
    h.deps.startApp = async () => { const app = await start(); h.setReady(false); return app }
    await expect(h.runner.setupApplication()).rejects.toThrow("GP_RLS_HOOK_NOT_ARMED")
    expect(h.pools[2].closed).toBe(true)
    expect(h.order).toContain("shutdown:2")
    expect(h.modulePools.every(pool => pool.closed)).toBe(true)
  })
  it("owner config zachowuje format tablicy bez zmiany oryginalnych options.database", async () => {
    const h = loadRunner(); const original = h.config.modules
    const array = Object.entries(original).map(([key, value]) => ({ key, ...value }))
    const local: any = { modules: array }
    await h.exports.__gpWithOwnerModules({ resolve: () => local }, async () => {
      expect(Array.isArray(local.modules)).toBe(true)
      expect(local.modules[0].options.database).toBeUndefined()
      expect(h.config.modules.auth.options.database).toBeUndefined()
    })
    expect(local.modules).toBe(array)
    expect(local.modules[0].options.database.clientUrl).toBe("auth-pool")
    expect(h.config.modules).toBe(original)
  })
})
