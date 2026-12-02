/**
 * v1.17.0 Story 3.7 AC1 — macierz tryb × instaluje/nie dla hooka RLS na boocie.
 *
 * Kształt realnego wejścia: loadery modułu `voucher` w kolejności z `index.ts`
 * (tak jak woła je MedusaAppLoader), rejestracja faz ADR-276 na ZAINSTALOWANYM,
 * załatanym `@medusajs/medusa/dist/loaders/index.js` (weryfikacja hashy łatki),
 * potem fazy F2→F4 tak, jak awaituje je załatany loader przed httpGuard —
 * bez żadnego żądania `/store/*`.
 */
import { ContainerRegistrationKeys as Keys, FeatureFlag, Modules } from "@medusajs/framework/utils"
import { dirname, join } from "node:path"

const INSTALLING = ["start", "develop", "exec", "worker", "medusaIntegrationTestRunner"] as const
const MIGRATION = ["db:migrate", "db:migrate:scripts", "db:sync-links", "user", "seed"] as const

function fixture() {
  const db = { raw: jest.fn(), client: { acquireConnection: jest.fn(), releaseConnection: jest.fn() } }
  const bus = { subscribe(event: string, _h: unknown, context: any) {
    const items = this.eventToSubscribersMap.get(event) ?? []
    this.eventToSubscribersMap.set(event, [...items, { id: context.subscriberId }])
  }, eventToSubscribersMap: new Map<string, Array<{ id: string }>>() }
  const values: Record<string, unknown> = {
    [Keys.PG_CONNECTION]: db, [Modules.EVENT_BUS]: bus, [Keys.LOGGER]: { info: jest.fn(), warn: jest.fn(), error: jest.fn() },
    [Modules.API_KEY]: { authenticate: jest.fn(async () => false) },
  }
  const container = { resolve: (key: string) => values[key] }
  return { db, bus, container }
}

type Env = { argv: string[]; env: Record<string, string | undefined> }
function processFor(mode: string): Env {
  const cli = "/repo/node_modules/@medusajs/cli/cli.js"
  if (mode === "worker") return { argv: [process.execPath, cli, "start"], env: { MEDUSA_WORKER_MODE: "worker" } }
  if (mode === "medusaIntegrationTestRunner") return { argv: [process.execPath, "/repo/node_modules/jest/bin/jest.js"], env: { TEST_TYPE: "integration:http" } }
  return { argv: [process.execPath, cli, mode], env: {} }
}

describe("Story 3.7 AC1 — instalacja hooka RLS na boocie (macierz trybów)", () => {
  const argv = process.argv
  const saved = { MEDUSA_WORKER_MODE: process.env.MEDUSA_WORKER_MODE, TEST_TYPE: process.env.TEST_TYPE }
  let hmr: jest.SpyInstance
  beforeEach(() => { hmr = jest.spyOn(FeatureFlag, "isFeatureEnabled").mockReturnValue(false) })
  afterEach(() => {
    hmr.mockRestore(); process.argv = argv
    for (const [k, v] of Object.entries(saved)) { if (v === undefined) delete process.env[k]; else process.env[k] = v }
    const loaderPath = join(dirname(require.resolve("@medusajs/medusa/package.json")), "dist/loaders/index.js")
    delete require(loaderPath).__gpBootPhasesCallbacks
    // Hak /store/* rejestrowany na tej samej klasie ApiLoader co w realnym boocie.
    const guard = require("../../../../lib/framework-patch-guard")
    const api = guard.resolveMedusaApiLoader()
    if (api) delete api[guard.GP_FRAMEWORK_PATCH_HOOK_FIELD]
  })

  async function boot(mode: string) {
    const p = processFor(mode)
    process.argv = p.argv
    delete process.env.MEDUSA_WORKER_MODE; delete process.env.TEST_TYPE
    Object.assign(process.env, p.env)
    const h = fixture()
    let voucher: any, hook: any, cache: any
    jest.isolateModules(() => {
      hook = require("../../../../lib/rls-pool-hook")
      cache = require("../../../../loaders/market-context-cache")
      voucher = require("../../index")
    })
    jest.spyOn(cache.marketContextCache, "ensureLoaded").mockResolvedValue(undefined)
    const loaders: Array<(a: unknown) => Promise<unknown>> = voucher.default.loaders
    const names = loaders.map(l => l.name)
    // Kolejność realnego bootu: rejestracja faz, potem kontrakt instalatora, potem seed.
    for (const l of loaders.filter(l => l.name !== "voucherSeedFixturesLoader" && l.name !== "assertRlsConnectionSourceLoader")) {
      await expect(l({ container: h.container })).resolves.toBeUndefined()
    }
    const loaderPath = join(dirname(require.resolve("@medusajs/medusa/package.json")), "dist/loaders/index.js")
    const gp = require(loaderPath).__gpBootPhasesCallbacks
    if (gp) {
      // Kolejność wg załatanego loadera Medusy (F2 → F3 → F4 → ready → httpGuard).
      gp.f2Begin(h.container)
      // subscribersLoader rdzenia między F2 begin/end: dwie zamknięte rejestracje ADR-276.
      h.bus.subscribe("payout.webhook_received", () => {}, { subscriberId: "payout-webhook-handler" })
      h.bus.subscribe("order.created", () => {}, { subscriberId: "configurable-notifications-handler" })
      gp.f2End(h.container); await gp.f3(h.container); await gp.f4(h.container); await gp.ready(h.container)
    }
    return { installed: hook.isRlsPoolHookInstalled(h.db) as boolean, names, armed: !!gp }
  }

  it.each(INSTALLING)("tryb %s: hook zainstalowany z bootu, przed pierwszym żądaniem", async mode => {
    const r = await boot(mode)
    expect(r.names).toContain("installRlsHookOnBootLoader")
    expect(r.armed).toBe(true)
    expect(r.installed).toBe(true)
  })

  it.each(MIGRATION)("tryb migracji %s: hook się nie instaluje", async mode => {
    const r = await boot(mode)
    expect(r.armed).toBe(false)
    expect(r.installed).toBe(false)
  })

  it("KU-53.7 (mutant): tryb instalujący bez zarejestrowanego instalatora odmawia startu", async () => {
    process.argv = processFor("start").argv
    let loader: any, reg: any
    jest.isolateModules(() => {
      reg = require("../../../../lib/boot/register-core-boot-phases")
      loader = require("../install-rls-hook-on-boot")
    })
    expect(reg.isCoreBootPhasesRegistered()).toBe(false)
    await expect(loader.default({ container: fixture().container })).rejects.toThrow("GP_RLS_HOOK_BOOT_INSTALLER_MISSING")
  })

  it("martwy default export loaders/market-context-cache.ts jest usunięty", () => {
    let cache: any
    jest.isolateModules(() => { cache = require("../../../../loaders/market-context-cache") })
    expect(cache.default).toBeUndefined()
  })
})
