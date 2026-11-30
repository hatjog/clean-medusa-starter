/**
 * v1.17.0 Story 3.3 (AD-79, ADR-253 pkt 4) — closed process mode table.
 *
 * The RLS pool hook installs only in modes that serve requests or run the
 * event worker; it never installs in migration/maintenance modes, where core
 * scripts run without a market context. The mode is detected EXPLICITLY from
 * the CLI command in argv — never from the absence of `ApiLoader`
 * (`db:migrate:scripts` boots `MedusaAppLoader` too). A mode outside the table
 * is a refusal to start with a code (KU-79.6). The Mercur CLI serving HTTP
 * (`@mercurjs/cli develop|start`) inherits `develop` / `start`.
 */
export const INSTALLING_MODES = Object.freeze([
  "start",
  "develop",
  "exec",
  "medusaIntegrationTestRunner",
  "worker",
] as const)

export const NON_INSTALLING_MODES = Object.freeze([
  "db:migrate",
  "db:migrate:scripts",
  "db:sync-links",
  "user",
  "seed",
] as const)

export type ProcessMode =
  | (typeof INSTALLING_MODES)[number]
  | (typeof NON_INSTALLING_MODES)[number]

export const PROCESS_MODE_REFUSED = "GP_PROCESS_MODE_REFUSED"
export const PROCESS_MODE_HOOK_FORBIDDEN = "GP_PROCESS_MODE_HOOK_FORBIDDEN"

export class ProcessModeRefusedError extends Error {
  readonly code = PROCESS_MODE_REFUSED
  constructor(readonly detected: string | null, readonly argv: readonly string[]) {
    super(`${PROCESS_MODE_REFUSED}: process mode ${detected ?? "<none>"} is not in the closed mode table (ADR-253 pkt 4)`)
    this.name = "ProcessModeRefusedError"
  }
}

export class ProcessModeHookForbiddenError extends Error {
  readonly code = PROCESS_MODE_HOOK_FORBIDDEN
  constructor(readonly mode: ProcessMode) {
    super(`${PROCESS_MODE_HOOK_FORBIDDEN}: RLS pool hook installed in non-installing mode ${mode} (KU-79.5)`)
    this.name = "ProcessModeHookForbiddenError"
  }
}

const ALL_MODES: readonly string[] = [...INSTALLING_MODES, ...NON_INSTALLING_MODES]
const CLI_BIN_RE = /(^|[\\/])(medusa|mercur|@medusajs[\\/]cli|@mercurjs[\\/]cli)([\\/]|$|\.js$|\.cjs$)/
const INTEGRATION_RUNNER = "medusaIntegrationTestRunner"

/**
 * Detects the mode from argv. Returns the command word following the medusa /
 * mercur CLI binary (`medusa db:migrate:scripts` -> `db:migrate:scripts`), or
 * `medusaIntegrationTestRunner` when the caller declares it (test runner).
 * Returns the raw command (possibly outside the table) or null when there is
 * no CLI command at all.
 */
export function detectProcessMode(
  argv: readonly string[],
  opts: { integrationTestRunner?: boolean; env?: Record<string, string | undefined> } = {}
): string | null {
  if (opts.integrationTestRunner) return INTEGRATION_RUNNER
  for (let i = 0; i < argv.length - 1; i++) {
    if (CLI_BIN_RE.test(argv[i])) {
      const cmd = argv[i + 1]
      return cmd && !cmd.startsWith("-") ? cmd : null
    }
  }
  return null
}

/** Resolves the mode against the closed table; outside the table = refusal (KU-79.6). */
export function resolveProcessMode(
  argv: readonly string[],
  opts: { integrationTestRunner?: boolean; env?: Record<string, string | undefined> } = {}
): { mode: ProcessMode; installsHook: boolean } {
  const detected = detectProcessMode(argv, opts)
  if (!detected || !ALL_MODES.includes(detected)) {
    throw new ProcessModeRefusedError(detected, argv)
  }
  const worker = opts.env?.MEDUSA_WORKER_MODE
  if (worker && !["shared", "server", "worker"].includes(worker)) {
    throw new ProcessModeRefusedError(`MEDUSA_WORKER_MODE=${worker}`, argv)
  }
  // Validate the CLI first; worker env never turns a maintenance/unknown CLI into start.
  const mode = (["start", "develop"].includes(detected) && worker === "worker"
    ? "worker" : detected) as ProcessMode
  if ((INSTALLING_MODES as readonly string[]).includes(mode) &&
    [opts.env?.MEDUSA_FF_BACKEND_HMR, opts.env?.MEDUSA_HMR_ENABLED].some(v => ["true", "1"].includes(v?.trim().toLowerCase() ?? ""))) {
    throw new Error("GP_RLS_HOOK_HMR_REFUSED")
  }
  return { mode, installsHook: (INSTALLING_MODES as readonly string[]).includes(mode) }
}

/** KU-79.5: an installed hook in a non-installing mode is a failure, not a warning. */
export function assertHookInstallAllowed(mode: ProcessMode, hookInstalled: boolean): void {
  if (hookInstalled && (NON_INSTALLING_MODES as readonly string[]).includes(mode)) {
    throw new ProcessModeHookForbiddenError(mode)
  }
}
