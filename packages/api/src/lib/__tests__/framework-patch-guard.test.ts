/**
 * v1.17.0 Story 2.2 (FR-1a, ADR-251 pkt 3): strażnik łatki @medusajs/framework
 * w obu kierunkach — KU-52.2..KU-52.6 (do wpięcia w bramkę 2.4).
 *
 * Człon „prawdziwy ApiLoader” kompiluje ZAINSTALOWANY `dist/http/router.js`
 * frameworka po nałożeniu pliku `patches/@medusajs__framework@2.14.2.patch`
 * (narzędziem `patch`, do katalogu tymczasowego) pod oryginalną ścieżką modułu,
 * więc mierzy treść łatki wobec realnego kodu 2.14.2, niezależnie od tego, czy
 * node_modules jest już załatany.
 */
import { execFileSync } from "node:child_process"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import Module from "node:module"

import {
  FrameworkPatchGuardError,
  GP_FRAMEWORK_PATCH_HOOK_FIELD,
  GP_FRAMEWORK_PATCH_MARKER_FIELD,
  GP_FRAMEWORK_PATCH_VERSION,
  registerStoreKeyMarketContextHook,
  resolveMedusaApiLoader,
} from "../framework-patch-guard"
import { storeKeyMarketContextHook } from "../store-key-market-context-hook"

const BACKEND_ROOT = path.resolve(__dirname, "../../../../..")
const PATCH_FILE = path.join(BACKEND_ROOT, "patches/@medusajs__framework@2.14.2.patch")

function patchedLoaderClass() {
  return {
    [GP_FRAMEWORK_PATCH_MARKER_FIELD]: GP_FRAMEWORK_PATCH_VERSION,
    [GP_FRAMEWORK_PATCH_HOOK_FIELD]: undefined,
  } as Record<string, unknown>
}

function loadPatchedRouterModule(): { ApiLoader: any } {
  const httpPath = require.resolve("@medusajs/framework/http", {
    paths: [require.resolve("@medusajs/medusa")],
  })
  const routerPath = path.join(path.dirname(httpPath), "router.js")
  const original = fs.readFileSync(routerPath, "utf8")
  let source = original
  if (!original.includes(GP_FRAMEWORK_PATCH_MARKER_FIELD)) {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "gp-fw-patch-"))
    const target = path.join(tmp, "dist/http/router.js")
    fs.mkdirSync(path.dirname(target), { recursive: true })
    fs.writeFileSync(target, original)
    execFileSync("patch", ["-p1", "--silent", "-i", PATCH_FILE], { cwd: tmp })
    source = fs.readFileSync(target, "utf8")
  }
  const m = new Module(routerPath) as any
  m.filename = routerPath
  m.paths = (Module as any)._nodeModulePaths(path.dirname(routerPath))
  m._compile(source, routerPath)
  // ApiLoader.load() reads configManager.config.projectConfig.http.*Cors.
  const { configManager } = m.require("../config")
  configManager.loadConfig({
    projectConfig: { projectConfig: { http: { adminCors: "", storeCors: "", authCors: "" } } },
    baseDir: BACKEND_ROOT,
    throwOnError: false,
  })
  return m.exports
}

async function loadAndCaptureStoreMiddleware(ApiLoader: any) {
  const uses: Array<{ ns: unknown; mw: any }> = []
  const app = {
    use: (ns: unknown, mw?: any) => {
      uses.push({ ns, mw })
    },
    _router: { stack: [] },
  }
  const logger = { debug() {}, info() {}, warn() {}, error() {} }
  const container = { resolve: () => logger }
  const sourceDir = fs.mkdtempSync(path.join(os.tmpdir(), "gp-api-src-"))
  const loader = new ApiLoader({ app, sourceDir, container })
  await loader.load()
  return { loader, uses }
}

describe("Story 2.2 — strażnik łatki @medusajs/framework (ADR-251)", () => {
  it("KU-52.3 — brak znacznika łatki: GP_FRAMEWORK_PATCH_MISSING", () => {
    expect(() => registerStoreKeyMarketContextHook({}, storeKeyMarketContextHook)).toThrow(
      /GP_FRAMEWORK_PATCH_MISSING/,
    )
    try {
      registerStoreKeyMarketContextHook(null, storeKeyMarketContextHook)
    } catch (e) {
      expect((e as FrameworkPatchGuardError).code).toBe("GP_FRAMEWORK_PATCH_MISSING")
    }
  })

  it("KU-52.6 — ten sam symbol po HMR przechodzi, inny symbol daje odmowę", () => {
    const cls = patchedLoaderClass()
    expect(registerStoreKeyMarketContextHook(cls, storeKeyMarketContextHook)).toBe("registered")
    expect(registerStoreKeyMarketContextHook(cls, storeKeyMarketContextHook)).toBe("already-registered")
    expect(() => registerStoreKeyMarketContextHook(cls, (core) => core)).toThrow(
      /GP_STORE_KEY_HOOK_CONFLICT/,
    )
  })

  describe("prawdziwy ApiLoader 2.14.2 z nałożoną łatką", () => {
    let ApiLoader: any
    beforeEach(() => {
      ApiLoader = loadPatchedRouterModule().ApiLoader
    })

    it("łatka wystawia znacznik o wersji z ADR-251", () => {
      expect(ApiLoader[GP_FRAMEWORK_PATCH_MARKER_FIELD]).toBe(GP_FRAMEWORK_PATCH_VERSION)
    })

    it("KU-52.2 — łatka bez zarejestrowanego haka odmawia w load()", async () => {
      await expect(loadAndCaptureStoreMiddleware(ApiLoader)).rejects.toThrow(
        /GP_STORE_KEY_HOOK_NOT_REGISTERED/,
      )
    })

    it("KU-52.4 — gałąź bez traceMiddleware: na /store zarejestrowane jest owinięcie haka", async () => {
      const wrapped = jest.fn()
      const hook = jest.fn(() => wrapped)
      registerStoreKeyMarketContextHook(ApiLoader, hook)
      ApiLoader.traceMiddleware = undefined
      const { uses } = await loadAndCaptureStoreMiddleware(ApiLoader)
      expect(hook).toHaveBeenCalledTimes(1)
      expect((hook.mock.calls[0] as any[])[0].name).toBe("ensurePublishableApiKeyMiddleware")
      expect(uses.some((u) => u.ns === "/store" && u.mw === wrapped)).toBe(true)
    })

    it("KU-52.5 — gałąź z traceMiddleware: owinięcie haka jest wejściem traceMiddleware", async () => {
      const wrapped = jest.fn()
      registerStoreKeyMarketContextHook(ApiLoader, () => wrapped)
      const traced: unknown[] = []
      ApiLoader.traceMiddleware = (handler: unknown) => {
        traced.push(handler)
        return handler
      }
      try {
        await loadAndCaptureStoreMiddleware(ApiLoader)
      } finally {
        ApiLoader.traceMiddleware = undefined
      }
      expect(traced).toContain(wrapped)
    })

    it("KU-52.6 — HMR: clearAllResources() + load() z tym samym symbolem przechodzi", async () => {
      registerStoreKeyMarketContextHook(ApiLoader, storeKeyMarketContextHook)
      const { loader } = await loadAndCaptureStoreMiddleware(ApiLoader)
      loader.clearAllResources()
      expect(registerStoreKeyMarketContextHook(ApiLoader, storeKeyMarketContextHook)).toBe(
        "already-registered",
      )
      await expect(loader.load()).resolves.toBeUndefined()
    })
  })

  it("resolveMedusaApiLoader rozwiązuje ApiLoader ze ścieżki @medusajs/medusa", () => {
    const ApiLoader = resolveMedusaApiLoader()
    expect(typeof ApiLoader).toBe("function")
  })
})
