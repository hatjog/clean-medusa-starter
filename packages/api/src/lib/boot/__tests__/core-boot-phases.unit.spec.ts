import { ContainerRegistrationKeys as Keys, Modules, FeatureFlag } from "@medusajs/framework/utils"
import { _resetRlsPoolHook, isRlsPoolHookInstalled } from "../../rls-pool-hook"
import { registerPostHookTask, runPostHookTasks } from "../post-hook-tasks"
import { createCoreBootPhases } from "../core-boot-phases"
import { execFileSync } from "node:child_process"
import { resolve } from "node:path"
import { resolveProcessMode } from "../process-mode-table"
import { registerCoreBootPhases } from "../register-core-boot-phases"
import { assertCoreBootDispositions, REQUIRED_CORE_DISPOSITIONS } from "../core-boot-dispositions"
import inventory from "../core-runtime-inventory.json"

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
  it("r9: decyzje oczekujące na pomiar żywy przechodzą do kontroli łatki", () => {
    const argv = process.argv
    const enabled = jest.spyOn(FeatureFlag, "isFeatureEnabled").mockReturnValue(false)
    try {
      process.argv = [process.execPath, "/repo/node_modules/@medusajs/cli/cli.js", "start"]
      try { registerCoreBootPhases(async () => {}) }
      catch (error) { expect(String(error)).toContain("GP_CORE_BOOT_PATCH_MISSING") }
    } finally { enabled.mockRestore(); process.argv = argv }
  })
  it("r9: osiem deklaracji startuje; mutant bez decyzji albo bez dowodu odmawia", () => {
    expect(inventory.surfaces).toContain("route:GET /admin/operator/refund-recovery")
    expect(() => assertCoreBootDispositions(inventory)).not.toThrow()
    expect(inventory.declared_dispositions.map(d => d.name)).toEqual([...REQUIRED_CORE_DISPOSITIONS])
    for (const name of REQUIRED_CORE_DISPOSITIONS) {
      const missing = { ...inventory, declared_dispositions: inventory.declared_dispositions.filter(d => d.name !== name) }
      expect(() => assertCoreBootDispositions(missing)).toThrow("GP_CORE_BOOT_DISPOSITIONS_PENDING")
      const pending = { ...inventory, pending_dispositions: [name] }
      expect(() => assertCoreBootDispositions(pending)).toThrow("GP_CORE_BOOT_DISPOSITIONS_PENDING")
      for (const field of [{ kind: "pending" }, { static_evidence: [] }, { status: "not_implemented" }]) {
        const mutant = { ...inventory, declared_dispositions: inventory.declared_dispositions.map(d => d.name === name ? { ...d, ...field } : d) }
        expect(() => assertCoreBootDispositions(mutant)).toThrow("GP_CORE_BOOT_DISPOSITIONS_PENDING")
      }
    }
  })
  it("r9: snapshot odpowiada źródłom populacji i istniejącym testom statycznym", () => {
    const root = resolve(__dirname, "../../../../../..")
    expect(() => execFileSync(process.execPath, ["scripts/story-3-3-core-runtime-inventory.cjs", "--check"], { cwd: root })).not.toThrow()
  })
  it("r9: nowa dziewiąta powierzchnia rdzenia bez decyzji blokuje boot", () => {
    const root = resolve(__dirname, "../../../../../..")
    const code = `
      const assert = require('node:assert/strict'), fs = require('node:fs');
      const {buildInventory} = require('./scripts/story-3-3-core-runtime-inventory.cjs');
      const {assertCoreBootDispositions} = require('./packages/api/src/lib/boot/core-boot-dispositions');
      const dir = '../../_bmad-output/releases/v1.17.0/implementation-artifacts/evidence/populacje/sm-1-powierzchnie.d/';
      const source = JSON.parse(fs.readFileSync(dir+'startowy.json'));
      source.surfaces.push({name:'subscriber:medusa:mutant9',class:'unknown9',detail:{producers:['medusa']},disposition:{kind:'pending',assigned_to:'3.3'}});
      const inventory = buildInventory(Buffer.from(JSON.stringify(source)),fs.readFileSync(dir+'admin-core.json'));
      assert(inventory.pending_dispositions.includes('subscriber:medusa:mutant9'));
      assert.throws(()=>assertCoreBootDispositions(inventory),/GP_CORE_BOOT_DISPOSITIONS_PENDING/);
      const fragment = JSON.parse(fs.readFileSync(dir+'admin-core.json'));
      const refund = fragment.surfaces.find(s=>s.name==='route:GET /admin/operator/refund-recovery');
      delete refund.disposition;
      const unassigned = buildInventory(fs.readFileSync(dir+'startowy.json'),Buffer.from(JSON.stringify(fragment)));
      assert(unassigned.pending_dispositions.includes(refund.name));
      assert.throws(()=>assertCoreBootDispositions(unassigned),/GP_CORE_BOOT_DISPOSITIONS_PENDING/);
    `
    expect(() => execFileSync(process.execPath, ["-e", code], { cwd: root })).not.toThrow()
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
  it("L3: seed loadera czeka na hook F4 i prime; inna pula nie wykonuje zadania", async () => {
    const h = fixture(), other = fixture()
    const seed = jest.fn(async () => {
      expect(isRlsPoolHookInstalled(h.db)).toBe(true)
      expect(h.prime).toHaveBeenCalledTimes(1)
    })
    registerPostHookTask(h.db, seed)
    await expect(runPostHookTasks(h.db)).rejects.toThrow("GP_RLS_HOOK_NOT_ARMED")
    expect(seed).not.toHaveBeenCalled()
    for (const f of [other, h]) {
      f.phases.f2Begin(f.container); registerClosed(f); f.phases.f2End(f.container)
      await f.phases.f3(f.container); await f.phases.f4(f.container)
      if (f === other) expect(seed).not.toHaveBeenCalled()
    }
    expect(seed).toHaveBeenCalledTimes(1)
    await runPostHookTasks(h.db)
    expect(seed).toHaveBeenCalledTimes(1)
  })
  it("L3: błąd zadania po hooku odmawia gotowości F4", async () => {
    const h = fixture()
    registerPostHookTask(h.db, async () => { throw new Error("seed failed") })
    h.phases.f2Begin(h.container); registerClosed(h); h.phases.f2End(h.container)
    await h.phases.f3(h.container)
    await expect(h.phases.f4(h.container)).rejects.toThrow("seed failed")
    await expect(h.phases.ready(h.container)).rejects.toThrow("GP_RLS_HOOK_NOT_ARMED")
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
