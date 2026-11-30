import { mkdtempSync, readFileSync, rmSync } from "node:fs"
import { join } from "node:path"
import { tmpdir } from "node:os"
import { ContainerRegistrationKeys, Modules } from "@medusajs/framework/utils"
import { _resetRlsPoolHook, installRlsPoolHook } from "../../../lib/rls-pool-hook"
import { collectRuntimeSurfaceRegistry, RuntimeRegistryProducerError } from "../../../lib/runtime-surface-registry"
import { captureAdminCoreRuntimeRegistry } from "../admin-core"

jest.mock("../../../lib/runtime-surface-registry", () => ({
  ...jest.requireActual("../../../lib/runtime-surface-registry"),
  collectRuntimeSurfaceRegistry: jest.fn(),
}))

describe("3.3 R2 runtime evidence from enforcing HTTP process", () => {
  const collect = collectRuntimeSurfaceRegistry as jest.Mock
  const old = process.env.GP_RLS_HOOK_RUNTIME_REGISTRY_OUT
  let dir: string
  beforeEach(() => {
    _resetRlsPoolHook(); collect.mockReset(); dir = mkdtempSync(join(tmpdir(), "gp-3-3-registry-"))
    process.env.GP_RLS_HOOK_RUNTIME_REGISTRY_OUT = join(dir, "runtime.json")
  })
  afterEach(() => {
    rmSync(dir, { recursive: true, force: true })
    if (old === undefined) delete process.env.GP_RLS_HOOK_RUNTIME_REGISTRY_OUT
    else process.env.GP_RLS_HOOK_RUNTIME_REGISTRY_OUT = old
  })
  function setup(hook = true) {
    const db = { client: { acquireConnection: async () => ({ query: async () => ({}), end: async () => {} }),
      releaseConnection: async (_c: unknown) => {} } }
    if (hook) installRlsPoolHook(db)
    const router = { stack: [] }; const eventBus = { eventToSubscribersMap: new Map() }
    const req: any = { app: { _router: router }, scope: { resolve: (key: string) => key === ContainerRegistrationKeys.PG_CONNECTION ? db : key === Modules.EVENT_BUS ? eventBus : undefined } }
    return { req, db, router, eventBus }
  }
  it("captures the current router and event bus without opening a contextless pool", async () => {
    const h = setup()
    collect.mockReturnValue({ schema: "gp.sm1.runtime-registry/1", surfaces: ["subscriber:medusa:test"] })
    captureAdminCoreRuntimeRegistry(h.req)
    expect(collect).toHaveBeenCalledWith({ router: h.router, eventBus: h.eventBus, adminCoreRollout: "off" })
    expect(JSON.parse(readFileSync(process.env.GP_RLS_HOOK_RUNTIME_REGISTRY_OUT!, "utf8"))).toMatchObject({
      schema: "gp.sm1.runtime-registry/1", pid: process.pid, hook_installed: true, surfaces: ["subscriber:medusa:test"],
    })
    await expect(h.db.client.acquireConnection()).rejects.toThrow("missing_market_context")
  })
  it("does not label an uninstalled hook as enforcing", () => {
    expect(() => captureAdminCoreRuntimeRegistry(setup(false).req)).toThrow("requires the installed RLS hook")
    expect(collect).not.toHaveBeenCalled()
  })
  it("records a producer failure instead of a false empty registry", () => {
    collect.mockImplementation(() => { throw new RuntimeRegistryProducerError("route_module_import_failed", ["fixture.ts"]) })
    captureAdminCoreRuntimeRegistry(setup().req)
    expect(JSON.parse(readFileSync(process.env.GP_RLS_HOOK_RUNTIME_REGISTRY_OUT!, "utf8"))).toMatchObject({
      producer_error: { reason: "route_module_import_failed", files: ["fixture.ts"] },
    })
  })
})
