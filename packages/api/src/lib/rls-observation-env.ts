/**
 * v1.17.0 Story 3.1 (KU-53.9): env contract of the RLS hook observation mode.
 * A leaf module (no imports) so the live install seat (`ensureRlsPoolHook`)
 * reads the request flag even where `rls-pool-hook` is replaced by a test double.
 */
/** Explicit env flag of observation mode; only the exact value `1` passes the guard. */
export const RLS_OBSERVATION_MODE_ENV = "GP_RLS_HOOK_OBSERVATION_MODE";
/** Output fragment (`sm-1-powierzchnie.d/<fragment>.json`) of the observation run. */
export const RLS_OBSERVATION_OUT_ENV = "GP_RLS_HOOK_OBSERVATION_OUT";

export function isRlsObservationModeRequested(env: Record<string, string | undefined>): boolean {
  return env[RLS_OBSERVATION_MODE_ENV] !== undefined && env[RLS_OBSERVATION_MODE_ENV] !== "";
}
