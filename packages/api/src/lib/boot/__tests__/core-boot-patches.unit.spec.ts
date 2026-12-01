import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import Module from "node:module"
import { execFileSync } from "node:child_process"
import { ContainerRegistrationKeys as Keys, FeatureFlag } from "@medusajs/framework/utils"
import { verifyCoreBootPatchFiles, registerCoreBootPhases } from "../register-core-boot-phases"
import inventory from "../core-runtime-inventory.json"

const root = path.resolve(__dirname, "../../../../../..")
const records = require("../core-boot-patch-integrity.json") as Array<{package: string; file: string; patch: string}>
const scratch: string[] = []
function patched(entry: typeof records[number]) {
  const original = path.join(path.dirname(require.resolve(`${entry.package}/package.json`)), entry.file)
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), "gp-boot-r8-")); scratch.push(temp)
  const target = path.join(temp, entry.file)
  fs.mkdirSync(path.dirname(target), { recursive: true }); fs.copyFileSync(original, target)
  // Działa także po zainstalowaniu łatki przez sesję główną.
  if (!fs.readFileSync(target, "utf8").includes(entry.file === "dist/database.js" ? "const immutableAuditTables = [" : "gp-core-boot@1")) {
    execFileSync("patch", ["--batch", "--fuzz=0", "-p1", "-i", path.join(root, "patches", entry.patch)], { cwd: temp })
  }
  return { source: fs.readFileSync(target, "utf8"), original, target }
}
function compile(source: string, filename: string, mocks: Record<string, unknown>) {
  const m = new Module(filename) as any
  m.filename = filename; m.paths = (Module as any)._nodeModulePaths(path.dirname(filename))
  const originalRequire = m.require.bind(m)
  m.require = (id: string) => id === "node:process" ? process : Object.prototype.hasOwnProperty.call(mocks, id) ? mocks[id] : originalRequire(id)
  // Module._compile używa natywnego globalThis, a Jest ma własny obiekt process.
  m._compile('const process = require("node:process");\n' + source, filename)
  return m.exports
}
afterEach(() => { for (const p of scratch.splice(0)) fs.rmSync(p, { recursive: true, force: true }) })

describe("ADR-276 łatki na prawdziwym kodzie Medusa 2.14.2", () => {
  it("r9: S-1 rejestruje boot z deklaracjami; pending odmawia; drugi runtime runnera ma świeży stan", () => {
    const files = records.map(entry => ({ entry, ...patched(entry) }))
    const sources = new Map(files.map(p => [p.original, p.source]))
    const loaderFile = files.find(p => p.entry.package === "@medusajs/medusa")!.original
    const runnerFile = files.find(p => p.entry.package === "@medusajs/test-utils")!.original
    const loader: any = { __gpBootPhasesPatch: "gp-core-boot@1" }
    jest.doMock(loaderFile, () => loader)
    jest.doMock(runnerFile, () => ({ __gpTestRunnerPhasesPatch: "gp-core-boot@1" }))
    const read = fs.readFileSync
    const readSpy = jest.spyOn(fs, "readFileSync").mockImplementation(((file: any, options: any) =>
      sources.has(String(file)) ? sources.get(String(file))! : (read as any)(file, options)) as any)
    const enabled = jest.spyOn(FeatureFlag, "isFeatureEnabled").mockReturnValue(false)
    const argv = process.argv
    try {
      process.argv = [process.execPath, "/repo/node_modules/@medusajs/cli/cli.js", "start"]
      expect(() => registerCoreBootPhases(async () => {})).not.toThrow()
      expect(loader.__gpBootPhasesCallbacks.f4).toEqual(expect.any(Function))
      ;(inventory.pending_dispositions as string[]).push("admin-core:mutant")
      expect(() => registerCoreBootPhases(async () => {})).toThrow("GP_CORE_BOOT_DISPOSITIONS_PENDING")
      inventory.pending_dispositions.pop()
      const first = loader.__gpBootPhasesCallbacks
      registerCoreBootPhases(async () => {}, { integrationTestRunner: true })
      const second = loader.__gpBootPhasesCallbacks
      registerCoreBootPhases(async () => {}, { integrationTestRunner: true })
      expect(second).not.toBe(first)
      expect(loader.__gpBootPhasesCallbacks).not.toBe(second)
    } finally {
      inventory.pending_dispositions.length = 0; process.argv = argv
      readSpy.mockRestore(); enabled.mockRestore()
      jest.dontMock(loaderFile); jest.dontMock(runnerFile)
    }
  })
  function boot(mutant?: string, workerMode = "shared", maintenance = false) {
    mutant = mutant ?? process.env.GP_BOOT_TEST_MUTANT
    const entry = records.find(r => r.package === "@medusajs/medusa")!
    const p = patched(entry)
    let source = p.source.replace('await import("@medusajs/core-flows")', 'require("@medusajs/core-flows")')
    if (mutant === "no-f4") source = source.replace("await gp.f4(container);", "")
    if (mutant === "no-ready") source = source.replaceAll("await gp.ready(container);", "")
    if (mutant === "no-f2") source = source.replace("gp.f2Begin(container);", "")
    if (mutant === "no-f3") source = source.replace("await gp.f3(container);", "")
    if (mutant === "no-f5") source = source.replace("await gp.f5(container, expressApp);", "")
    const order: string[] = []; let armed = false; let begun = false
    const config = { projectConfig: { workerMode }, modules: {} }
    const container: any = { register() {}, resolve: (key: string) => key === Keys.CONFIG_MODULE ? config : {} }
    const loader = compile(source, p.original, {
      "@medusajs/framework": { container, policiesLoader: async () => {}, MedusaAppLoader: class { async load() {
        order.push("modules"); return { modules: {}, onApplicationStart: async () => { order.push("lifecycle"); if (!armed && !maintenance) throw new Error("unarmed consumer") } }
      } } },
      "@medusajs/framework/config": { configLoader: async () => ({ logger: {} }) },
      "@medusajs/framework/database": { pgConnectionLoader: async () => {} },
      "@medusajs/framework/feature-flags": { featureFlagsLoader: async () => {} },
      "@medusajs/framework/links": { LinkLoader: class { async load() {} } },
      "@medusajs/framework/workflows": { WorkflowLoader: class { async load() { order.push("workflows") } } },
      "@medusajs/framework/subscribers": { SubscriberLoader: class { async load() { if (!begun && !maintenance) throw new Error("filter missing"); order.push("subscribers") } } },
      "@medusajs/framework/jobs": { JobLoader: class { async load() { order.push("jobs"); if (!armed && !maintenance) throw new Error("unarmed job") } } },
      "@medusajs/framework/utils": { ContainerRegistrationKeys: Keys, getResolvedPlugins: async () => [], mergePluginModules() {}, promiseAll: Promise.all.bind(Promise) },
      "@medusajs/core-flows": { createDefaultsWorkflow: () => ({ run: async () => { order.push("defaults"); if (armed) throw new Error("early hook") } }) },
      "./admin": { __esModule: true, default: async () => {} },
      "./api": { __esModule: true, default: async () => { order.push("routes") } },
      "@medusajs/framework/http": { expressLoader: async () => ({ shutdown() {} }) },
    })
    loader.__gpBootPhasesCallbacks = {
      f2Begin() { begun = true; order.push("F2") }, f2Abort() {}, f2End() { order.push("F2-end") },
      async f3() { order.push("F3") }, async f4() { armed = true; order.push("F4") },
      async ready() { order.push("ready"); if (!armed) throw new Error("GP_RLS_HOOK_NOT_ARMED") },
      f5() { order.push("F5") }, httpGuard: () => () => {},
    }
    return { loader, order, run: () => loader.default({ directory: root, expressApp: { use() {} } }) }
  }
  it.each(["shared", "server", "worker"])("F2-F5 awaitowane w %s, defaults przed uzbrojeniem, F5 przed konsumentem", async mode => {
    const h = boot(undefined, mode); await h.run()
    expect(h.order).toEqual(["modules", "workflows", "F2", "subscribers", "F2-end", "defaults", "F3", "F4", "ready",
      ...(mode !== "server" ? ["jobs"] : []), ...(mode !== "worker" ? ["routes"] : []), "F5", "ready", "lifecycle"])
  })
  it("łatka bez callbacków GP nie dochodzi do defaults/jobów/HTTP", async () => {
    const h = boot(); delete h.loader.__gpBootPhasesCallbacks
    await expect(h.run()).rejects.toThrow("GP_BOOT_PHASE_CALLBACKS_MISSING")
    expect(h.order).toEqual(["modules", "workflows"])
  })
  it("jawny tryb maintenance nie wymaga callbacków instalujących hook", async () => {
    const argv = process.argv
    process.argv = [process.execPath, "/repo/node_modules/@medusajs/cli/cli.js", "user"]
    try {
      const h = boot(undefined, "server", true); delete h.loader.__gpBootPhasesCallbacks
      await h.run()
      expect(h.order).toEqual(["modules", "workflows", "subscribers", "defaults", "routes", "lifecycle"])
    } finally { process.argv = argv }
  })
  it("mutant F4 zatrzymuje boot przed rejestracją jobów", async () => {
    const h = boot("no-f4"); await expect(h.run()).rejects.toThrow("GP_RLS_HOOK_NOT_ARMED")
    expect(h.order).not.toContain("jobs"); expect(h.order).not.toContain("lifecycle")
  })
  it("mutant F2 nie rejestruje subscriberów", async () => {
    const h = boot("no-f2"); await expect(h.run()).rejects.toThrow("filter missing")
    expect(h.order).not.toContain("defaults")
  })
  it("mutanty kontroli ready i publikacji F5 zmieniają obserwowaną sekwencję", async () => {
    const a = boot("no-ready"); await a.run(); expect(a.order.filter(n => n === "ready")).toHaveLength(0)
    const b = boot("no-f5"); await b.run(); expect(b.order).not.toContain("F5")
  })
  it("skrót każdej łatki zgadza się z wynikiem patch; mutant treści mimo znacznika odmawia", () => {
    const files = new Map(records.map(r => [r.package + "/" + r.file, patched(r).target]))
    const resolve = (pkg: string, file: string) => files.get(pkg + "/" + file)!
    expect(() => verifyCoreBootPatchFiles(resolve, true)).not.toThrow()
    fs.appendFileSync(resolve("@medusajs/test-utils", "dist/database.js"), "\n// mutant preserved marker\n")
    expect(() => verifyCoreBootPatchFiles(resolve, true)).toThrow("GP_CORE_BOOT_PATCH_MISSING")
  })
  it.each(records.filter(r => ["@medusajs/rbac", "@medusajs/translation"].includes(r.package)))("F3 $package czeka na synchronizację; lifecycle nie powtarza jej", async entry => {
    const p = patched(entry)
    if (process.env.GP_BOOT_TEST_MUTANT === "detached-sync") {
      p.source = p.source.replace("await this.onApplicationStart();", "void this.onApplicationStart();")
        .replace("await this.onApplicationStart_();", "void this.onApplicationStart_();")
    }
    const utils: any = { ...require("@medusajs/framework/utils"), MedusaService: () => class {}, EmitEvents: () => () => {}, InjectManager: () => () => {}, InjectTransactionManager: () => () => {}, MedusaContext: () => () => {} }
    const Service = compile(p.source, p.original, { "@medusajs/framework/utils": utils }).default
    const service = new Service({})
    const method = entry.package === "@medusajs/rbac" ? "onApplicationStart" : "onApplicationStart_"
    let release!: () => void
    service[method] = jest.fn(() => new Promise<void>(resolve => { release = resolve }))
    const maintenance = new Service({})
    maintenance[method] = jest.fn(async () => {})
    await maintenance.__hooks.onApplicationStart()
    expect(maintenance[method]).toHaveBeenCalledTimes(1)
    const sync = service.__gpBootSync(); expect(service.__gpBootSynced).not.toBe(true)
    release(); await sync; await service.__hooks.onApplicationStart()
    expect(service[method]).toHaveBeenCalledTimes(1)
    // Mutant F3 rejection pozostawia instancję niezsynchronizowaną.
    const rejected = new Service({}); rejected[method] = jest.fn(async () => { throw new Error("rejected") })
    await expect(rejected.__gpBootSync()).rejects.toThrow("rejected")
    expect(rejected.__gpBootSynced).not.toBe(true)
  })
})
