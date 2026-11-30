import { ContainerRegistrationKeys as Keys, Modules, FeatureFlag } from "@medusajs/framework/utils"
import { _resetRlsPoolHook, isRlsPoolHookInstalled } from "../../rls-pool-hook"
import { createCoreBootPhases } from "../core-boot-phases"
import { execFileSync } from "node:child_process"
import { resolve } from "node:path"
import { resolveProcessMode } from "../process-mode-table"
import { registerCoreBootPhases } from "../register-core-boot-phases"

describe("ADR-276 F2-F5 — kontrola kolejności przed pierwszym żądaniem", () => {
  beforeEach(() => _resetRlsPoolHook())
  it.each(["MEDUSA_FF_BACKEND_HMR", "MEDUSA_HMR_ENABLED"])("%s odmawia wyłącznie trybu instalującego", flag => {
    const argv = [process.execPath, "/repo/node_modules/@medusajs/cli/cli.js", "start"]
    for (const value of ["true", "TRUE", "True", "1"]) expect(() => resolveProcessMode(argv, { env: { [flag]: value } })).toThrow("GP_RLS_HOOK_HMR_REFUSED")
    expect(resolveProcessMode(argv, { env: { [flag]: "false" } }).installsHook).toBe(true)
    expect(resolveProcessMode([...argv.slice(0, 2), "user"], { env: { [flag]: "true" } }).installsHook).toBe(false)
  })
  it("flaga HMR z rozwiązanej konfiguracji również odmawia w S-1", () => {
    const argv = process.argv; process.argv = [process.execPath, "/repo/node_modules/@medusajs/cli/cli.js", "start"]
    const enabled = jest.spyOn(FeatureFlag, "isFeatureEnabled").mockReturnValue(true)
    try { expect(() => registerCoreBootPhases(async () => {})).toThrow("GP_RLS_HOOK_HMR_REFUSED") }
    finally { enabled.mockRestore(); process.argv = argv }
  })
  it("nieukończone dyspozycje i runner nie mogą uruchomić częściowej implementacji", () => {
    const argv = process.argv
    const enabled = jest.spyOn(FeatureFlag, "isFeatureEnabled").mockReturnValue(false)
    try {
      process.argv = [process.execPath, "/repo/node_modules/@medusajs/cli/cli.js", "start"]
      expect(() => registerCoreBootPhases(async () => {})).toThrow("GP_CORE_BOOT_DISPOSITIONS_PENDING")
      process.argv[2] = "medusaIntegrationTestRunner"
      expect(() => registerCoreBootPhases(async () => {})).toThrow("GP_TEST_RUNNER_PHASES_NOT_IMPLEMENTED")
    } finally { enabled.mockRestore(); process.argv = argv }
  })
  function fixture() {
    const db = { raw: jest.fn(), client: { acquireConnection: jest.fn(), releaseConnection: jest.fn() } }
    const bus = { subscribe(event: string, _handler: unknown, context: any) {
      const items = this.eventToSubscribersMap.get(event) ?? []
      this.eventToSubscribersMap.set(event, [...items, { id: context.subscriberId }])
    }, eventToSubscribersMap: new Map<string, Array<{ id: string }>>() }
    const rbac = { __gpRbacLifecyclePatch: "gp-core-boot@1", __gpBootSync: jest.fn(async () => {}) }
    const translation = { __gpTranslationLifecyclePatch: "gp-core-boot@1", __gpBootSync: jest.fn(async () => {}) }
    const apiKey = { authenticate: jest.fn() }
    const values: Record<string, unknown> = { [Keys.PG_CONNECTION]: db, [Modules.EVENT_BUS]: bus,
      [Modules.RBAC]: rbac, [Modules.TRANSLATION]: translation, [Modules.API_KEY]: apiKey }
    const container = { resolve: (key: string) => values[key] }
    const prime = jest.fn(async () => {})
    const publish = jest.fn()
    const phases = createCoreBootPhases({ prime, publish })
    return { db, bus, rbac, translation, container, prime, publish, phases }
  }
  function registerClosed(h: ReturnType<typeof fixture>) {
    h.bus.subscribe("payout.webhook_received", () => {}, { subscriberId: "payout-webhook-handler" })
    h.bus.subscribe("order.created", () => {}, { subscriberId: "configurable-notifications-handler" })
  }
  it("F2 odrzuca obie rejestracje, F3 czeka, F4 uzbraja przed /admin i webhookami, F5 publikuje raz", async () => {
    const h = fixture()
    h.phases.f2Begin(h.container); registerClosed(h); h.phases.f2End(h.container)
    expect(h.bus.eventToSubscribersMap.size).toBe(0)
    expect(isRlsPoolHookInstalled(h.db)).toBe(false)
    await h.phases.f3(h.container)
    expect(h.rbac.__gpBootSync).toHaveBeenCalledTimes(1)
    expect(h.translation.__gpBootSync).toHaveBeenCalledTimes(1)
    await h.phases.f4(h.container)
    await h.phases.ready(h.container)
    expect(isRlsPoolHookInstalled(h.db)).toBe(true)
    for (const path of ["/admin/recovery", "/hooks/payment/stripe"]) {
      const next = jest.fn(); h.phases.httpGuard(h.container)({ originalUrl: path }, {}, next)
      expect(next).toHaveBeenCalledTimes(1)
    }
    h.phases.f5(h.container, {}); h.phases.f5(h.container, {})
    expect(h.publish).toHaveBeenCalledTimes(1)
    expect(h.publish.mock.calls[0]).toHaveLength(3)
  })
  it("mutant bez F2 odmawia F3 przed synchronizacją", async () => {
    const h = fixture(); registerClosed(h)
    await expect(h.phases.f3(h.container)).rejects.toThrow("GP_BOOT_PHASE_ORDER_REFUSED")
    expect(h.rbac.__gpBootSync).not.toHaveBeenCalled()
  })
  it("mutant odrzuconej synchronizacji F3 nie uzbraja ani nie potwierdza gotowości", async () => {
    const h = fixture(); h.phases.f2Begin(h.container); registerClosed(h); h.phases.f2End(h.container)
    h.rbac.__gpBootSync.mockRejectedValueOnce(new Error("sync rejected"))
    await expect(h.phases.f3(h.container)).rejects.toThrow("GP_BOOT_PHASE_SYNC_FAILED")
    await expect(h.phases.f4(h.container)).rejects.toThrow("GP_BOOT_PHASE_ORDER_REFUSED")
    expect(isRlsPoolHookInstalled(h.db)).toBe(false)
  })
  it("mutant bez F4 odmawia przed jobami, a pierwszy dowolny HTTP daje 503", async () => {
    const h = fixture()
    await expect(h.phases.ready(h.container)).rejects.toThrow("GP_RLS_HOOK_NOT_ARMED")
    const res = { status: jest.fn().mockReturnThis(), json: jest.fn() }; const next = jest.fn()
    h.phases.httpGuard(h.container)({ originalUrl: "/admin/recovery" }, res, next)
    expect(res.status).toHaveBeenCalledWith(503)
    expect(res.json).toHaveBeenCalledWith({ code: "GP_RLS_HOOK_NOT_ARMED" })
    expect(next).not.toHaveBeenCalled()
  })
  it("odmowa F2 odtwarza subscribe i nie uruchamia pozostałych faz", () => {
    const h = fixture(); const original = h.bus.subscribe
    h.phases.f2Begin(h.container); h.phases.f2Abort(h.container)
    expect(h.bus.subscribe).toBe(original)
    expect(() => h.phases.f2End(h.container)).toThrow("GP_BOOT_PHASE_ORDER_REFUSED")
  })
  it("świeży proces: pierwsze HTTP /admin/recovery ma hook; mutant bez F4 dostaje 503", () => {
    const root = resolve(__dirname, "../../../../../..")
    const script = resolve(root, "integration-tests/manual/story-3-3-r8-first-request.cjs")
    const run = (args: string[]) => JSON.parse(execFileSync(process.execPath, [script, ...args], { cwd: root, encoding: "utf8", timeout: 30000 }).trim())
    const good = run([])
    expect(good.status).toBe(200); expect(good.body.hook_installed).toBe(true)
    expect(good.body.pid).not.toBe(process.pid)
    expect(run(["--skip-f4"])).toEqual({ status: 503, body: { code: "GP_RLS_HOOK_NOT_ARMED" } })
  }, 65000)
})
