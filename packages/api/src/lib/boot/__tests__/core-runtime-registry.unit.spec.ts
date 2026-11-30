import { mkdtempSync, readFileSync, rmSync } from "node:fs"
import { join } from "node:path"
import { tmpdir } from "node:os"
import { ContainerRegistrationKeys as Keys, Modules } from "@medusajs/framework/utils"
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
    expect(h.capture().declared_dispositions.filter((d: any) => d.status === "declared")).toEqual([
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
