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
