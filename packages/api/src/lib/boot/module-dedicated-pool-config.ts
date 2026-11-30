import { checkBootInstanceIdentity, BootIdentityVerdict } from "./instance-identity-guard"
import { detectProcessMode, resolveProcessMode } from "./process-mode-table"

/** Metadane/build/unit nie ładują aplikacji. Każdy rzeczywisty tryb jest jawny. */
export function dedicatedPoolsInstall(
  env: NodeJS.ProcessEnv,
  argv: readonly string[],
  variables: readonly string[],
  guard: (env: NodeJS.ProcessEnv) => BootIdentityVerdict = checkBootInstanceIdentity,
): boolean {
  const detected = detectProcessMode(argv)
  if (detected === "build" || (detected === null && env.TEST_TYPE === "unit")) return false
  const { installsHook } = resolveProcessMode(argv, {
    integrationTestRunner: detected === null && ["integration:http", "integration:modules"].includes(env.TEST_TYPE || ""), env,
  })
  if (!installsHook) return false
  for (const variable of variables) {
    if (!env[variable]?.trim()) throw new Error(`GP_MODULE_POOL_URL_REQUIRED: ${variable}`)
    try {
      const url = new URL(env[variable]!)
      if (!["postgres:", "postgresql:"].includes(url.protocol)) throw new Error("protocol")
    } catch { throw new Error(`GP_MODULE_POOL_URL_INVALID: ${variable}`) }
  }
  // Także exec i runner: instrumentation.register() nie jest tam wywoływane.
  const verdict = guard(env)
  if (!verdict.allowed) throw new Error(`${verdict.code}: ${verdict.detail}`)
  return true
}

/** Kontrola rozwiązanej konfiguracji, także po transformacji withMercur/defineConfig. */
export function assertCoreModulePools(config: any, installs: boolean, env: NodeJS.ProcessEnv): void {
  if (!installs) return
  const modules = Array.isArray(config.modules) ? config.modules : Object.entries(config.modules || {}).map(([key, value]) => ({ key, ...(value as object) }))
  for (const module of modules) {
    if (module.options?.database && !["auth", "workflows"].includes(module.key)) throw new Error(`GP_MODULE_POOL_CONFIG_REFUSED: ${module.key}`)
  }
  for (const [key, resolve, variable, application] of [
    ["workflows", "@medusajs/medusa/workflow-engine-inmemory", "GP_WORKFLOW_ENGINE_DATABASE_URL", "gp-workflow-engine"],
    ["auth", "@medusajs/medusa/auth", "GP_AUTH_IDENTITY_DATABASE_URL", "gp-auth-identity"],
  ]) {
    const found = modules.filter((m: any) => m.key === key)
    if (found.length !== 1 || found[0].resolve !== resolve) throw new Error(`GP_MODULE_POOL_ENGINE_REFUSED: ${key}`)
    const db = found[0].options?.database
    if (!db || !env[variable]?.trim() || db.clientUrl !== env[variable] || db.connection || db.host ||
        Object.keys(db).sort().join(",") !== "clientUrl,driverOptions,pool" ||
        Object.keys(db.pool || {}).sort().join(",") !== "max,min" ||
        Object.keys(db.driverOptions || {}).join(",") !== "connection" ||
        Object.keys(db.driverOptions?.connection || {}).join(",") !== "application_name" ||
        db.pool?.min !== 0 || db.pool?.max !== 4 || db.driverOptions?.connection?.application_name !== application) {
      throw new Error(`GP_MODULE_POOL_CONFIG_REFUSED: ${key}`)
    }
  }
}
