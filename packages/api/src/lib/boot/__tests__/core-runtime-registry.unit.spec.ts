import { mkdtempSync, readFileSync, rmSync } from "node:fs"
import { join } from "node:path"
import { tmpdir } from "node:os"
import { ContainerRegistrationKeys as Keys, Modules, FeatureFlag } from "@medusajs/framework/utils"
import { _resetRlsPoolHook, installRlsPoolHook } from "../../rls-pool-hook"
import { expectedModeSurfaces, publishCoreRuntimeRegistry } from "../core-runtime-registry"
import inventory from "../core-runtime-inventory.json"

describe("ADR-276 rejestr tylko po rejestracji powierzchni", () => {
  let dir: string
  beforeEach(() => { _resetRlsPoolHook(); dir = mkdtempSync(join(tmpdir(), "gp-3-3-registry-")) })
  afterEach(() => rmSync(dir, { recursive: true, force: true }))
  function setup(mode = "shared", hook = true) {
    const db = { client: { acquireConnection: async () => ({ query: async () => ({ rows: [] }) }), releaseConnection: async () => {} } }
    if (hook) installRlsPoolHook(db)
    const bus = { eventToSubscribersMap: new Map() }; const router = { stack: [] }
    const container = { resolve: (key: string) => key === Keys.PG_CONNECTION ? db : key === Modules.EVENT_BUS ? bus :
      key === Keys.CONFIG_MODULE ? { projectConfig: { workerMode: mode } } : undefined }
    const collect = jest.fn(() => ({ admin_core_rollout: "off" as "on" | "off", schema: "gp.sm1.runtime-registry/1" as const, surfaces: ["route:GET /admin/recovery", "subscriber:gp:test", "job:gp:test"],
      counts: {}, routes_source: "process_router" as const, producer: "backend process (observation mode start)" as const, not_captured: [] as string[] }))
    const deps = { collect, inventory: { source: "fixture", source_sha256: "fixture", surfaces: ["route:GET /admin/recovery", "subscriber:gp:test", "job:gp:test"], pending_dispositions: [] as string[], declared_dispositions: inventory.declared_dispositions }, out: join(dir, "runtime.json"), runId: "unit-run" }
    const capture = () => { publishCoreRuntimeRegistry(container, { _router: router }, [], deps); return JSON.parse(readFileSync(deps.out, "utf8")) }
    return { container, deps, collect, db, bus, router, capture }
  }
  it("producent zapisuje pid/hook/rollout/phase i zerowy zbiór pending wyłącznie przy pokryciu", () => {
    const h = setup()
    expect(h.capture()).toMatchObject({ capture_run_id: "unit-run", pid: process.pid, hook_installed: true, phase: "post_registration", pending_dispositions: [], incomplete: false,
      admin_core_rollout: "off", counts_by_kind: { route: 1, subscriber: 1, job: 1 } })
    expect(h.collect).toHaveBeenCalledWith({ router: h.router, eventBus: h.bus, adminCoreRollout: "off" })
    expect(h.capture().declared_dispositions).toHaveLength(8)
    expect(h.capture().declared_dispositions.filter((d: any) => d.status === "implemented" && d.live_status === "PASS")).toHaveLength(7)
    expect(h.capture().declared_dispositions.filter((d: any) => d.status === "implemented" && d.live_status === "NEEDS-LIVE-RUN")).toEqual([
      expect.objectContaining({ name: "admin-core:module-loaders", live_status: "NEEDS-LIVE-RUN" }),
    ])
  })
  it.each([undefined, "0", "true", "yes", "", "1"])("integracja ADR-277: F5 przekazuje ścisły rollout %s do rzeczywistego producenta", value => {
    const previous = process.env.GP_ADMIN_CORE_MARKET_CONTEXT_ENABLED
    try {
      if (value === undefined) delete process.env.GP_ADMIN_CORE_MARKET_CONTEXT_ENABLED
      else process.env.GP_ADMIN_CORE_MARKET_CONTEXT_ENABLED = value
      const h = setup()
      const actual = jest.requireActual("../../runtime-surface-registry").collectRuntimeSurfaceRegistry
      h.collect.mockImplementation((opts: any = {}) => actual({ ...opts, sources: [], workflows: { getWorkflows: () => new Map() },
        surfaceSources: [] }))
      const doc = h.capture()
      expect(doc.producer_error).toBeUndefined()
      expect(doc.admin_core_rollout).toBe(value === "1" ? "on" : "off")
      expect(h.collect).toHaveBeenCalledWith(expect.objectContaining({ adminCoreRollout: value === "1" ? "on" : "off" }))
    } finally {
      if (previous === undefined) delete process.env.GP_ADMIN_CORE_MARKET_CONTEXT_ENABLED
      else process.env.GP_ADMIN_CORE_MARKET_CONTEXT_ENABLED = previous
    }
  })
  it.each(Object.entries(inventory.runtime_load_conditions).filter(([, c]) => c.kind === "feature_flag").flatMap(([route]) =>
    ["shared", "server", "worker"].flatMap(mode => [false, true].map(enabled => [route, mode, enabled] as const))))(
    "r12: %s mode=%s translation=%s ocenia oba mutanty", (route, mode, enabled) => {
    const old = FeatureFlag.isFeatureEnabled("translation")
    try {
      FeatureFlag.setFlag("translation", enabled)
      const h = setup(mode), expected = enabled && mode !== "worker"
      Object.assign(h.deps.inventory, { runtime_load_conditions: inventory.runtime_load_conditions })
      h.deps.inventory.surfaces = [route]
      h.collect.mockReturnValue({ ...h.collect(), surfaces: expected ? [route] : [] })
      expect(h.capture()).toMatchObject({ incomplete: false, runtime_configuration: { feature_flags: { translation: enabled } } })
      h.collect.mockReturnValue({ ...h.collect(), surfaces: expected ? [] : [route] })
      expect(h.capture()).toMatchObject(expected ? { incomplete: true, missing: [route] } : { incomplete: true, unexpected: [route] })
    } finally { FeatureFlag.setFlag("translation", old) }
  })
  it.each(["production", "database_test", "worker"])("r12: smoke qualification %s i mutant obecności", basis => {
    const saved = { ...process.env }
    try {
      process.env.GP_INSTANCE_ID = "gp-prod"
      process.env.GP_SMOKE_JOB_TRIGGERS = "1"
      process.env.DATABASE_URL = basis === "production" ? "postgres://u@h/gp_prod" : "postgres://u@h/gp_story_33_test"
      const h = setup(basis === "worker" ? "worker" : "server"), expected = basis === "database_test"
      const routes = Object.entries(inventory.runtime_load_conditions).filter(([, c]) => c.kind === "smoke_test").map(([name]) => name)
      Object.assign(h.deps.inventory, { runtime_load_conditions: inventory.runtime_load_conditions })
      h.deps.inventory.surfaces = routes
      h.collect.mockReturnValue({ ...h.collect(), surfaces: expected ? routes : [] })
      expect(h.capture()).toMatchObject({ incomplete: false, runtime_configuration: { smoke_test_instance: basis !== "production" } })
      h.collect.mockReturnValue({ ...h.collect(), surfaces: expected ? [] : routes })
      expect(h.capture()).toMatchObject(expected ? { incomplete: true, missing: routes.slice().sort() } : { incomplete: true, unexpected: routes.slice().sort() })
    } finally { process.env = saved }
  })
  it.each([undefined, "true", "1"])("r12: smoke=%s zapisuje konfigurację procesu i ocenia oba mutanty", value => {
    const saved = { ...process.env }
    try {
      process.env.GP_INSTANCE_ID = "gp-test"
      if (value === undefined) delete process.env.GP_SMOKE_JOB_TRIGGERS
      else process.env.GP_SMOKE_JOB_TRIGGERS = value
      const enabled = value === "1", h = setup("server")
      const route = "route:POST /admin/operator/smoke/jobs/domain-event-outbox-relay/tick"
      Object.assign(h.deps.inventory, { runtime_load_conditions: inventory.runtime_load_conditions })
      h.deps.inventory.surfaces = [route]
      h.collect.mockReturnValue({ ...h.collect(), surfaces: enabled ? [route] : [] })
      expect(h.capture()).toMatchObject({ incomplete: false, runtime_configuration: { env: { GP_SMOKE_JOB_TRIGGERS: value === undefined ? null : value === "1" ? "1" : "other" }, smoke_test_instance: true } })
      h.collect.mockReturnValue({ ...h.collect(), surfaces: enabled ? [] : [route] })
      expect(h.capture()).toMatchObject(enabled ? { incomplete: true, missing: [route] } : { incomplete: true, unexpected: [route] })
    } finally { process.env = saved }
  })
  it("brak hooka jest incomplete; producent nie rzuca w HTTP", () => {
    expect(setup("shared", false).capture()).toMatchObject({ hook_installed: false, incomplete: true })
  })
  it("błąd producenta jest producer_error bez cudzego SQL/URI", () => {
    const h = setup(); h.collect.mockImplementation(() => { throw new Error("secret text must not escape") })
    const doc = h.capture(); expect(doc.producer_error).toEqual({ reason: "post_registration_capture_failed" })
    expect(JSON.stringify(doc)).not.toContain("secret text")
  })
  it("błąd zapisu nie rzuca do requestu", () => {
    const h = setup(); h.deps.out = dir
    expect(() => publishCoreRuntimeRegistry(h.container, {}, [], h.deps)).not.toThrow()
  })
  it("mutant niepełnego spisu, nieznanej powierzchni i pending nie dostaje kompletności", () => {
    const h = setup(); h.deps.inventory.surfaces.push("job:gp:missing")
    h.deps.inventory.pending_dispositions.push("admin-core:module-loaders")
    h.collect.mockReturnValue({ ...h.collect(), surfaces: ["subscriber:gp:mutant"] })
    expect(h.capture()).toMatchObject({ incomplete: true, unexpected: ["subscriber:gp:mutant"], pending_dispositions: ["admin-core:module-loaders"] })
  })
  it.each(["shared", "server", "worker"])("oczekiwana populacja %s wyklucza zamknięte subscribery", mode => {
    const names = ["route:GET /admin/recovery", "subscriber:gp:test", "job:gp:test", "subscriber:mercur:payout-webhook", "subscriber:medusa:configurable-notifications"]
    expect(expectedModeSurfaces(names, mode)).toEqual(names.slice(0, 3).filter(n => !(mode === "worker" && n.startsWith("route:")) && !(mode === "server" && n.startsWith("job:"))))
  })
  it("worker bez HTTP dostaje pusty router, a rzeczywista trasa w worker jest unexpected", () => {
    const h = setup("worker")
    h.collect.mockReturnValue({ ...h.collect(), surfaces: ["subscriber:gp:test", "job:gp:test"] })
    publishCoreRuntimeRegistry(h.container, undefined, [], h.deps)
    expect(h.collect).toHaveBeenLastCalledWith({ router: { stack: [] }, eventBus: h.bus, adminCoreRollout: "off" })
    expect(JSON.parse(readFileSync(h.deps.out, "utf8")).incomplete).toBe(false)
    h.collect.mockReturnValue({ ...h.collect(), surfaces: ["subscriber:gp:test", "job:gp:test", "route:GET /admin/recovery"] })
    expect(h.capture()).toMatchObject({ incomplete: true, unexpected: ["route:GET /admin/recovery"] })
    expect(h.collect).toHaveBeenLastCalledWith({ router: h.router, eventBus: h.bus, adminCoreRollout: "off" })
  })
})
