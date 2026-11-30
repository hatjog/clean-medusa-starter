import { createHash } from "node:crypto"
import { readFileSync } from "node:fs"
import { dirname, join } from "node:path"
import { CORE_BOOT_PATCH_VERSION, createCoreBootPhases } from "./core-boot-phases"
import { publishCoreRuntimeRegistry } from "./core-runtime-registry"
import { resolveProcessMode } from "./process-mode-table"
import integrity from "./core-boot-patch-integrity.json"
import inventory from "./core-runtime-inventory.json"
import { FeatureFlag } from "@medusajs/framework/utils"

let registered = false
export function isCoreBootPhasesRegistered(): boolean { return registered }

export function verifyCoreBootPatchFiles(resolveFile: (pkg: string, file: string) => string) {
  for (const entry of integrity) {
    const bytes = readFileSync(resolveFile(entry.package, entry.file), "utf8").replace(/\r\n/g, "\n")
    if (createHash("sha256").update(bytes).digest("hex") !== entry.sha256) {
      throw new Error(`GP_CORE_BOOT_PATCH_MISSING: ${entry.package}`)
    }
  }
}

/** S-1: odmowa jest błędem loadera modułu, awaitowanym przez MedusaAppLoader. */
export function registerCoreBootPhases(prime: (container: any) => Promise<void>) {
  const decision = resolveProcessMode(process.argv, { env: process.env,
    integrationTestRunner: ["integration:http", "integration:modules"].includes(process.env.TEST_TYPE ?? "") })
  if (!decision.installsHook) return
  if (FeatureFlag.isFeatureEnabled("backend_hmr")) throw new Error("GP_RLS_HOOK_HMR_REFUSED")
  // Runner ma inny lifecycle pul. Brak gotowej czwartej łatki jest jawną odmową,
  // nie fallbackiem do konfiguracji właściciela albo do uzbrojonej puli fixture.
  if (decision.mode === "medusaIntegrationTestRunner") {
    throw new Error("GP_TEST_RUNNER_PHASES_NOT_IMPLEMENTED: DW-15-1151")
  }
  // Częściowe wdrożenie nie otwiera okna na niezatwierdzone acquire bootu.
  // Kontynuacja musi zamknąć dyspozycje na podstawie S-1b, a nie wyzerować licznik.
  if (inventory.pending_dispositions.length) {
    throw new Error("GP_CORE_BOOT_DISPOSITIONS_PENDING: DW-15-1152")
  }
  const resolveFile = (pkg: string, file: string) => join(dirname(require.resolve(`${pkg}/package.json`)), file)
  verifyCoreBootPatchFiles(resolveFile)
  const loader = require(resolveFile("@medusajs/medusa", "dist/loaders/index.js"))
  if (loader.__gpBootPhasesPatch !== CORE_BOOT_PATCH_VERSION) throw new Error("GP_CORE_BOOT_PATCH_MISSING")
  if (registered) return
  loader.__gpBootPhasesCallbacks = createCoreBootPhases({ prime, publish: publishCoreRuntimeRegistry })
  registered = true
}
