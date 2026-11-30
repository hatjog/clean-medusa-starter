import { ContainerRegistrationKeys } from "@medusajs/framework/utils"
import { detectProcessMode, resolveProcessMode } from "./boot/process-mode-table"
import { isRlsPoolHookInstalled } from "./rls-pool-hook"

let integrationRunnerDeclared = false
/** One-way declaration from the native runner entry, never an opt-out. */
export function declareSystemMarketIntegrationRunner(): void { integrationRunnerDeclared = true }

/** ADR-276 §4(iii): backup refusal, independent of the F4 boot callback. */
export function assertSystemMarketHookArmed(runtimeContainer?: { resolve: (key: string) => unknown }): void {
  const detected = detectProcessMode(process.argv)
  // Same metadata-only unit entry as module-dedicated-pool-config. A real CLI
  // always wins, even when TEST_TYPE=unit; a declared native runner wins too.
  if (detected === null && process.env.TEST_TYPE === "unit" && !integrationRunnerDeclared) return
  const decision = resolveProcessMode(process.argv, { env: process.env,
    integrationTestRunner: detected === null && (integrationRunnerDeclared ||
      ["integration:http", "integration:modules"].includes(process.env.TEST_TYPE ?? "")) })
  if (!decision.installsHook) return
  let db: Parameters<typeof isRlsPoolHookInstalled>[0]
  try {
    // Resolve on EVERY call: the native runner replaces PG_CONNECTION between
    // cases. No cached pool, historical boolean or caller-supplied readiness.
    db = require("@medusajs/framework").container.resolve(ContainerRegistrationKeys.PG_CONNECTION)
  } catch { /* A missing runtime pool is an unarmed runtime. */ }
  if (!isRlsPoolHookInstalled(db)) {
    throw Object.assign(new Error("GP_RLS_HOOK_NOT_ARMED"), { code: "GP_RLS_HOOK_NOT_ARMED" })
  }
  if (runtimeContainer) {
    let local: Parameters<typeof isRlsPoolHookInstalled>[0]
    try { local = runtimeContainer.resolve(ContainerRegistrationKeys.PG_CONNECTION) as typeof local } catch { /* Refuse below. */ }
    if (!isRlsPoolHookInstalled(local)) {
      throw Object.assign(new Error("GP_RLS_HOOK_NOT_ARMED"), { code: "GP_RLS_HOOK_NOT_ARMED" })
    }
  }
}
