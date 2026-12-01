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

/**
 * v1.17.0 Story 2.4 (FR-1b, AC5): konsument hasha łatki w `node_modules`.
 * pnpm zapisuje hash łatki z lockfile w nazwie katalogu `.pnpm`
 * (`<pkg>@<ver>_patch_hash=<hash>`; nazwa bywa obcięta — porównanie prefiksem).
 * `node_modules` dowiązany (worktree) = NOT_MEASURED `linked_node_modules`, nie cisza.
 */
type TargetCheck = {
  file: string
  markers: string[]
  verdict: "OK" | "TARGET_MISSING" | "MARKER_UNDECLARED" | "MARKER_MISSING" | "RUNTIME_SYMBOL_MISSING"
}
type ConsumerHashResult =
  | { status: "NOT_MEASURED"; reason: "linked_node_modules" | "no_node_modules" }
  | {
      status: "MATCH" | "MISMATCH"
      patches: Array<{
        key: string
        lockfileHash: string
        installed: string[]
        targets: TargetCheck[]
        ok: boolean
      }>
    }

function lockfilePatches(lockText: string): Record<string, { hash: string; path?: string }> {
  const out: Record<string, { hash: string; path?: string }> = {}
  const block = lockText.replace(/\r\n/g, "\n").split(/^patchedDependencies:\n/m)[1] ?? ""
  let key: string | null = null
  for (const line of block.split("\n")) {
    if (line && !line.startsWith(" ")) break
    const k = line.match(/^  '?(@?[^'\s]+@[^'\s:]+)'?:\s*$/)
    if (k) {
      key = k[1]
      continue
    }
    const h = line.match(/^    hash:\s*([0-9a-f]{64})\s*$/)
    if (h && key) out[key] = { ...out[key], hash: h[1] }
    const p = line.match(/^    path:\s*(\S+)\s*$/)
    if (p && key) out[key] = { ...out[key], path: p[1] }
  }
  return out
}

/**
 * R-2 (review 2.4) + checkpoint 2.4 runda 2: każdy plik docelowy łatki (`+++ b/<plik>`)
 * ma JAWNIE zadeklarowane znaczniki runtime (tabela PATCH_MARKERS poniżej, opis w
 * patches/README.md). Znacznik musi być kodem (porównanie po usunięciu komentarzy
 * i znormalizowaniu białych znaków), jednoznaczny (obecny w nowej stronie hunków,
 * nieobecny w starej) i — gdzie zadeklarowano — sprawdzony w runtime przez require
 * zainstalowanego modułu. Komentarz z treścią znacznika nie daje MATCH.
 */
type MarkerSpec = { markers: string[]; runtime?: { symbol: string; check: (mod: any) => boolean } }
const PATCH_MARKERS: Record<string, Record<string, MarkerSpec>> = {
  "@medusajs/test-utils@2.14.2": {
    "dist/database.js": {
      markers: ["const immutableAuditTables = [", "if (immutableAuditTables.includes(table_name)) continue;"],
    },
    "dist/medusa-test-runner.js": { markers: ['exports.__gpTestRunnerPhasesPatch = "gp-core-boot@1";',
      "await gpWithOwnerModules(container, async () => {", "this.gpSupport().destroyRunnerPools([...fixtureModulePools, fixturePool])", "await gp.ready(appContainer);"] },
  },
  "@medusajs/medusa@2.14.2": {
    "dist/loaders/index.js": { markers: ['exports.__gpBootPhasesPatch = "gp-core-boot@1";', "await gp.f4(container);", "await gp.f5(container, expressApp);"] },
  },
  "@medusajs/rbac@2.14.2": {
    "dist/services/rbac-module-service.js": { markers: ['RbacModuleService.prototype.__gpRbacLifecyclePatch = "gp-core-boot@1";', "await this.onApplicationStart();"] },
  },
  "@medusajs/translation@2.14.2": {
    "dist/services/translation-module.js": { markers: ['TranslationModuleService.prototype.__gpTranslationLifecyclePatch = "gp-core-boot@1";', "await this.onApplicationStart_();"] },
  },
  "@medusajs/framework@2.14.2": {
    "dist/http/router.js": {
      markers: [
        'ApiLoader.__gpStoreKeyContextPatch = "gp-store-key-context@1";',
        "const gpWrappedPublishableKeyMiddleware = gpStoreKeyContextHook(ensure_publishable_api_key_1.ensurePublishableApiKeyMiddleware);",
      ],
      runtime: {
        symbol: "ApiLoader.__gpStoreKeyContextPatch",
        check: (mod) => mod?.ApiLoader?.[GP_FRAMEWORK_PATCH_MARKER_FIELD] === GP_FRAMEWORK_PATCH_VERSION,
      },
    },
  },
  // v1.17.0 Story 8.3 (ADR-270, DW-15-088): compensation of authorizePaymentSessionStep.
  "@medusajs/core-flows@2.14.2": {
    "dist/payment/steps/authorize-payment-session.js": {
      markers: [
        "if (payment.captured_at || payment.captures?.length > 0) { return; } try { await paymentModule.cancelPayment(payment.id); }",
        "logger.error(`Error was thrown trying to cancel payment - ${payment.id} - ${e}`); throw e; }",
      ],
    },
  },
  "@mercurjs/core@2.1.1": {
    ".medusa/server/src/api/store/products/middlewares.js": {
      markers: [
        "const query = req.scope.resolve(utils_1.ContainerRegistrationKeys.QUERY);",
        "filterableFields.id = { $in: Array.from(visibleProductIds) };",
      ],
    },
    ".medusa/server/src/api/store/sellers/[id]/route.js": {
      markers: ["...req.filterableFields, }, }, { locale: req.locale, });"],
    },
    ".medusa/server/src/api/store/sellers/route.js": {
      markers: ["pagination: req.queryConfig.pagination, }, { locale: req.locale, });"],
    },
    ".medusa/server/src/modules/seller/models/seller.js": {
      markers: [
        "name: utils_1.model.text().searchable().translatable(),",
        "description: utils_1.model.text().translatable().nullable(),",
      ],
    },
  },
}

/** Removes JS comments (string/template aware) and collapses whitespace. */
function codeOnly(src: string): string {
  let out = ""
  let i = 0
  while (i < src.length) {
    const c = src[i]
    const n = src[i + 1]
    if (c === "/" && n === "/") {
      while (i < src.length && src[i] !== "\n") i++
      continue
    }
    if (c === "/" && n === "*") {
      const end = src.indexOf("*/", i + 2)
      i = end < 0 ? src.length : end + 2
      out += " "
      continue
    }
    if (c === '"' || c === "'" || c === "`") {
      let j = i + 1
      while (j < src.length && src[j] !== c) j += src[j] === "\\" ? 2 : 1
      out += src.slice(i, j + 1)
      i = j + 1
      continue
    }
    out += c
    i++
  }
  return out.replace(/\s+/g, " ")
}

const norm = (s: string) => s.replace(/\s+/g, " ").trim()

// Sides are kept per hunk: a hunk may start or end inside a comment, so the
// comment stripper must not run across hunk boundaries.
type PatchTarget = { file: string; oldHunks: string[]; newHunks: string[] }
function patchTargets(patchText: string): PatchTarget[] {
  const out: PatchTarget[] = []
  let cur: PatchTarget | null = null
  for (const line of patchText.replace(/\r\n/g, "\n").split("\n")) {
    const t = line.match(/^\+\+\+ b\/(.+)$/)
    if (t) {
      cur = { file: t[1], oldHunks: [], newHunks: [] }
      out.push(cur)
      continue
    }
    if (!cur || line.startsWith("--- ") || line.startsWith("diff ") || line.startsWith("index ")) continue
    if (line.startsWith("@@")) {
      cur.oldHunks.push("")
      cur.newHunks.push("")
      continue
    }
    const k = cur.newHunks.length - 1
    if (k < 0) continue
    if (line.startsWith("+")) cur.newHunks[k] += line.slice(1) + "\n"
    else if (line.startsWith("-")) cur.oldHunks[k] += line.slice(1) + "\n"
    else if (line.startsWith(" ")) {
      cur.oldHunks[k] += line.slice(1) + "\n"
      cur.newHunks[k] += line.slice(1) + "\n"
    }
  }
  return out
}

function measureConsumerHash(backendRoot: string): ConsumerHashResult {
  const nm = path.join(backendRoot, "node_modules")
  let st: fs.Stats
  try {
    st = fs.lstatSync(nm)
  } catch {
    return { status: "NOT_MEASURED", reason: "no_node_modules" }
  }
  if (st.isSymbolicLink()) return { status: "NOT_MEASURED", reason: "linked_node_modules" }
  const locked = lockfilePatches(fs.readFileSync(path.join(backendRoot, "pnpm-lock.yaml"), "utf8"))
  const dirs = fs.readdirSync(path.join(nm, ".pnpm"))
  const patches = Object.entries(locked).map(([key, meta]) => {
    const lockfileHash = meta.hash
    const pkgName = key.slice(0, key.lastIndexOf("@"))
    const prefix = `${key.replace(/\//g, "+")}_patch_hash=`
    const matched = dirs.filter((d) => d.startsWith(prefix))
    const installed = matched.map((d) => d.slice(prefix.length).split("_")[0])
    const patchFile = path.join(backendRoot, meta.path ?? `patches/${key.replace(/\//g, "__")}.patch`)
    const wanted = fs.existsSync(patchFile) ? patchTargets(fs.readFileSync(patchFile, "utf8")) : []
    const targets: TargetCheck[] = []
    for (const d of matched) {
      for (const w of wanted) {
        const f = path.join(nm, ".pnpm", d, "node_modules", pkgName, w.file)
        const spec = PATCH_MARKERS[key]?.[w.file]
        let verdict: TargetCheck["verdict"] = "OK"
        if (!fs.existsSync(f)) verdict = "TARGET_MISSING"
        else if (!spec || spec.markers.length === 0) verdict = "MARKER_UNDECLARED"
        else {
          const code = codeOnly(fs.readFileSync(f, "utf8"))
          if (!spec.markers.every((m) => code.includes(norm(m)))) verdict = "MARKER_MISSING"
          else if (spec.runtime) {
            let ok = false
            try {
              // Native Node loader (not the jest registry): the real installed module.
              const m = new Module(f) as any
              m.filename = f
              m.paths = (Module as any)._nodeModulePaths(path.dirname(f))
              m._compile(fs.readFileSync(f, "utf8"), f)
              ok = spec.runtime.check(m.exports)
            } catch {
              ok = false
            }
            if (!ok) verdict = "RUNTIME_SYMBOL_MISSING"
          }
        }
        targets.push({ file: path.relative(nm, f), markers: spec?.markers ?? [], verdict })
      }
    }
    const ok =
      installed.length > 0 &&
      installed.every((h) => h.length >= 16 && lockfileHash.startsWith(h)) &&
      wanted.length > 0 &&
      targets.length > 0 &&
      targets.every((t) => t.verdict === "OK")
    return { key, lockfileHash, installed, targets, ok }
  })
  return { status: patches.every((p) => p.ok) ? "MATCH" : "MISMATCH", patches }
}

describe("Story 2.4 — konsument hasha łatki w node_modules (AC5)", () => {
  const H = "6f7b58dc7a02b380dcb2640e3c083c16b0bc0d7c84f108a000fa89bd1994a9cf"
  const MARKER = 'ApiLoader.__gpStoreKeyContextPatch = "gp-store-key-context@1";'
  const [M1, M2] = PATCH_MARKERS["@medusajs/framework@2.14.2"]["dist/http/router.js"].markers
  const FAKE_TARGETS: Record<string, string> = {
    patched: `class ApiLoader {}\n${M1}\nconst gpStoreKeyContextHook = (m) => m;\nconst ensure_publishable_api_key_1 = { ensurePublishableApiKeyMiddleware: () => {} };\n${M2}\nmodule.exports = { ApiLoader };\n`,
    unpatched: "class ApiLoader {}\nmodule.exports = { ApiLoader };\n",
    // Mutant (checkpoint 2.4 MEDIUM): comment kept, implementation removed.
    "comment-only": `/**\n * GP local patch (ADR-251): marker of the patched ApiLoader.\n * ${M1}\n */\n// ${M2}\nmodule.exports = {};\n`,
    // Mutant: marker text present as code, but the runtime symbol is never set.
    "dead-code": `class ApiLoader {}\nif (false) {\n${M1}\nconst gpStoreKeyContextHook = (m) => m;\nconst ensure_publishable_api_key_1 = {};\n${M2}\n}\nmodule.exports = { ApiLoader };\n`,
  }
  function fakeBackend(
    installedHash: string | null,
    linked = false,
    target: "patched" | "missing" | "unpatched" | "comment-only" | "dead-code" = "patched",
  ) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "gp-consumer-hash-"))
    fs.writeFileSync(
      path.join(dir, "pnpm-lock.yaml"),
      `lockfileVersion: '9.0'\r\n\r\npatchedDependencies:\r\n  '@medusajs/framework@2.14.2':\r\n    hash: ${H}\r\n    path: patches/x.patch\r\n\r\nimporters:\r\n`,
    )
    fs.mkdirSync(path.join(dir, "patches"))
    fs.writeFileSync(
      path.join(dir, "patches/x.patch"),
      `diff --git a/dist/http/router.js b/dist/http/router.js\n--- a/dist/http/router.js\n+++ b/dist/http/router.js\n@@ -1,1 +1,2 @@\n+${MARKER}\n x\n`,
    )
    const real = path.join(dir, linked ? "real_nm" : "node_modules")
    fs.mkdirSync(path.join(real, ".pnpm"), { recursive: true })
    if (installedHash) {
      const pkgDir = path.join(
        real,
        ".pnpm",
        `@medusajs+framework@2.14.2_patch_hash=${installedHash}_63ae2a42`,
        "node_modules/@medusajs/framework",
      )
      fs.mkdirSync(path.join(pkgDir, "dist/http"), { recursive: true })
      if (target !== "missing") {
        fs.writeFileSync(
          path.join(pkgDir, "dist/http/router.js"),
          FAKE_TARGETS[target],
        )
      }
    }
    if (linked) fs.symlinkSync(real, path.join(dir, "node_modules"))
    return dir
  }

  it("R-2: katalog .pnpm z dobrym hashem, ale bez pliku docelowego = MISMATCH TARGET_MISSING", () => {
    const r = measureConsumerHash(fakeBackend(H.slice(0, 55), false, "missing"))
    expect(r.status).toBe("MISMATCH")
    if (r.status !== "NOT_MEASURED") {
      expect(r.patches[0].targets.map((t) => t.verdict)).toEqual(["TARGET_MISSING"])
      expect(r.patches[0].targets[0].file).toContain("dist/http/router.js")
    }
  })

  it("R-2: plik docelowy bez znacznika łatki = MISMATCH MARKER_MISSING", () => {
    const r = measureConsumerHash(fakeBackend(H.slice(0, 55), false, "unpatched"))
    expect(r.status).toBe("MISMATCH")
    if (r.status !== "NOT_MEASURED") {
      expect(r.patches[0].targets.map((t) => t.verdict)).toEqual(["MARKER_MISSING"])
    }
  })

  it("checkpoint 2.4 MEDIUM: mutant — komentarz ze znacznikiem zachowany, implementacja usunięta = MISMATCH MARKER_MISSING", () => {
    const r = measureConsumerHash(fakeBackend(H.slice(0, 55), false, "comment-only"))
    expect(r.status).toBe("MISMATCH")
    if (r.status !== "NOT_MEASURED") {
      expect(r.patches[0].targets.map((t) => t.verdict)).toEqual(["MARKER_MISSING"])
    }
  })

  it("checkpoint 2.4 MEDIUM: znacznik jako martwy kod bez symbolu runtime = MISMATCH RUNTIME_SYMBOL_MISSING", () => {
    const r = measureConsumerHash(fakeBackend(H.slice(0, 55), false, "dead-code"))
    expect(r.status).toBe("MISMATCH")
    if (r.status !== "NOT_MEASURED") {
      expect(r.patches[0].targets.map((t) => t.verdict)).toEqual(["RUNTIME_SYMBOL_MISSING"])
    }
  })

  it("checkpoint 2.4: każdy plik docelowy realnych łatek ma jawne znaczniki, jednoznaczne wobec starej strony hunków", () => {
    const locked = lockfilePatches(fs.readFileSync(path.join(BACKEND_ROOT, "pnpm-lock.yaml"), "utf8"))
    expect(Object.keys(locked).sort()).toEqual(Object.keys(PATCH_MARKERS).sort())
    for (const [key, meta] of Object.entries(locked)) {
      const targets = patchTargets(fs.readFileSync(path.join(BACKEND_ROOT, meta.path!), "utf8"))
      expect(targets.map((t) => t.file).sort()).toEqual(Object.keys(PATCH_MARKERS[key]).sort())
      for (const t of targets) {
        for (const m of PATCH_MARKERS[key][t.file].markers) {
          const inNew = t.newHunks.some((h) => codeOnly(h).includes(norm(m)))
          const inOld = t.oldHunks.some((h) => codeOnly(h).includes(norm(m)))
          expect([key, t.file, m, inNew, inOld]).toEqual([key, t.file, m, true, false])
        }
      }
    }
  })

  it("checkpoint 2.4: kontrola runtime — zainstalowany router.js frameworka niesie ApiLoader.__gpStoreKeyContextPatch", () => {
    const httpPath = require.resolve("@medusajs/framework/http", {
      paths: [require.resolve("@medusajs/medusa")],
    })
    const routerPath = path.join(path.dirname(httpPath), "router.js")
    const code = codeOnly(fs.readFileSync(routerPath, "utf8"))
    const spec = PATCH_MARKERS["@medusajs/framework@2.14.2"]["dist/http/router.js"]
    const m = new Module(routerPath) as any
    m.filename = routerPath
    m.paths = (Module as any)._nodeModulePaths(path.dirname(routerPath))
    m._compile(fs.readFileSync(routerPath, "utf8"), routerPath)
    // Both must be TRUE (checkpoint 2.4, codex r2): an unpatched install gives false/false,
    // which an agreement-only assertion would pass.
    expect(spec.markers.every((x) => code.includes(norm(x)))).toBe(true)
    expect(spec.runtime!.check(m.exports)).toBe(true)
    // eslint-disable-next-line no-console
    console.log(`[runtime-symbol] ${spec.runtime!.symbol}=${String(m.exports.ApiLoader?.[GP_FRAMEWORK_PATCH_MARKER_FIELD])}`)
  })

  it("hash w nazwie katalogu .pnpm zgodny z lockfile i plik docelowy ze znacznikiem = MATCH", () => {
    expect(measureConsumerHash(fakeBackend(H.slice(0, 55))).status).toBe("MATCH")
  })

  it("inny hash zainstalowanej łatki = MISMATCH", () => {
    expect(measureConsumerHash(fakeBackend("0".repeat(55))).status).toBe("MISMATCH")
  })

  it("brak załatanego katalogu (łatka nie nałożona) = MISMATCH", () => {
    expect(measureConsumerHash(fakeBackend(null)).status).toBe("MISMATCH")
  })

  it("dowiązany node_modules = NOT_MEASURED linked_node_modules, nie cisza", () => {
    expect(measureConsumerHash(fakeBackend(H, true))).toEqual({
      status: "NOT_MEASURED",
      reason: "linked_node_modules",
    })
  })

  it("realny GP/backend: NOT_MEASURED tylko z nazwaną przyczyną, inaczej MATCH", () => {
    const r = measureConsumerHash(BACKEND_ROOT)
    // eslint-disable-next-line no-console
    console.log(`[consumer-hash] ${JSON.stringify(r)}`)
    if (r.status === "NOT_MEASURED") {
      expect(r.reason).toBe("linked_node_modules")
    } else {
      expect(r.status).toBe("MATCH")
    }
  })
})
