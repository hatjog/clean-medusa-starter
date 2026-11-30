import { createHash } from "node:crypto"
import { readFileSync } from "node:fs"
import { dirname, join } from "node:path"
import { CORE_BOOT_PATCH_VERSION, createCoreBootPhases } from "./core-boot-phases"
import { publishCoreRuntimeRegistry } from "./core-runtime-registry"
import { resolveProcessMode } from "./process-mode-table"
import integrity from "./core-boot-patch-integrity.json"
import inventory from "./core-runtime-inventory.json"
import { FeatureFlag } from "@medusajs/framework/utils"
import { assertCoreBootDispositions } from "./core-boot-dispositions"
import { declareSystemMarketIntegrationRunner } from "../system-market-hook-guard"

let registered = false
export function isCoreBootPhasesRegistered(): boolean { return registered }

export function verifyCoreBootPatchFiles(resolveFile: (pkg: string, file: string) => string, runner = false) {
  for (const entry of integrity.filter(e => runner || e.package !== "@medusajs/test-utils")) {
    const bytes = readFileSync(resolveFile(entry.package, entry.file), "utf8").replace(/\r\n/g, "\n")
    if (createHash("sha256").update(bytes).digest("hex") !== entry.sha256) {
      throw new Error(`GP_CORE_BOOT_PATCH_MISSING: ${entry.package}`)
    }
  }
}

/** S-1: odmowa jest błędem loadera modułu, awaitowanym przez MedusaAppLoader. */
export function registerCoreBootPhases(prime: (container: any) => Promise<void>, options: { integrationTestRunner?: boolean } = {}) {
  const decision = resolveProcessMode(process.argv, { env: process.env,
    integrationTestRunner: options.integrationTestRunner === true || ["integration:http", "integration:modules"].includes(process.env.TEST_TYPE ?? "") })
  if (!decision.installsHook) return
  if (FeatureFlag.isFeatureEnabled("backend_hmr")) throw new Error("GP_RLS_HOOK_HMR_REFUSED")
  assertCoreBootDispositions(inventory)
  const resolveFile = (pkg: string, file: string) => join(dirname(require.resolve(`${pkg}/package.json`)), file)
  const runner = decision.mode === "medusaIntegrationTestRunner"
  if (runner) declareSystemMarketIntegrationRunner()
  verifyCoreBootPatchFiles(resolveFile, runner)
  if (runner && require(resolveFile("@medusajs/test-utils", "dist/medusa-test-runner.js")).__gpTestRunnerPhasesPatch !== CORE_BOOT_PATCH_VERSION) {
    throw new Error("GP_CORE_BOOT_PATCH_MISSING: @medusajs/test-utils")
  }
  const loader = require(resolveFile("@medusajs/medusa", "dist/loaders/index.js"))
  if (loader.__gpBootPhasesPatch !== CORE_BOOT_PATCH_VERSION) throw new Error("GP_CORE_BOOT_PATCH_MISSING")
  // Runner kończy poprzedni runtime przed następnym przypadkiem, ale ponownie
  // używa globalnego kontenera. Stan F2–F5 musi należeć do nowej puli/cyklu.
  if (registered && !runner) return
  loader.__gpBootPhasesCallbacks = createCoreBootPhases({ prime, publish: publishCoreRuntimeRegistry })
  registered = true
}
