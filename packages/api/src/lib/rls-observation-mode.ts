/**
 * v1.17.0 Story 3.1 (FR-2, AD-53 rule 2, KU-53.9): boot entry of the RLS hook
 * observation mode. Requested only by `GP_RLS_HOOK_OBSERVATION_MODE=1`; the
 * guard in `rls-pool-hook.ts` refuses the start on anything but a `*_test`
 * database with a positive `live` stack marker. Observations are written to
 * `GP_RLS_HOOK_OBSERVATION_OUT` (a fragment of `sm-1-powierzchnie.d/`).
 */
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";

import { isRlsObservationModeRequested } from "./rls-observation-env";
import {
  RUNTIME_REGISTRY_SCHEMA,
  RuntimeRegistryProducerError,
  collectRuntimeSurfaceRegistry,
  filePatternFilter,
  routesFromRouter,
  setRouteTemplates,
  type EventBusLike,
  type RouterLike,
} from "./runtime-surface-registry";

import {
  RLS_OBSERVATION_OUT_ENV,
  RlsObservationRecorder,
  assertRlsObservationModeAllowed,
  installRlsPoolHook,
  revokeRlsObservationMode,
  type HookLogger,
  type ObservationFragment,
} from "./rls-pool-hook";

type RawPg = {
  client?: unknown;
  raw?: (sql: string) => Promise<unknown>;
};

export function writeObservationFragment(path: string, fragment: ObservationFragment): void {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, JSON.stringify(fragment, null, 2) + "\n", "utf8");
}

/** What the live seat knows about THIS process (fix round 2): its router and event bus. */
export type RuntimeHandles = { router?: RouterLike | null; eventBus?: EventBusLike | null };

export async function startRlsObservationMode(
  pgConnection: RawPg,
  logger: HookLogger | undefined,
  env: Record<string, string | undefined>,
  runtime: RuntimeHandles = {}
): Promise<void> {
  const out = env[RLS_OBSERVATION_OUT_ENV];
  const query = async (sql: string) =>
    (await (pgConnection.raw as (s: string) => Promise<unknown>)(sql)) as {
      rows?: Array<Record<string, unknown>>;
    };
  let database: string | null = null;
  const recorder = new RlsObservationRecorder((fragment) => {
    writeObservationFragment(out as string, { ...fragment, meta: { ...fragment.meta, database } });
  });
  let grant;
  try {
    grant = await assertRlsObservationModeAllowed(query, env, recorder);
  } catch (error) {
    logger?.error?.("RLS observation mode start refused", { error: (error as Error).message });
    throw error;
  }
  database = grant.database;
  const initial = recorder.toFragment();
  writeObservationFragment(out as string, { ...initial, meta: { ...initial.meta, database } });
  installRlsPoolHook(pgConnection as Parameters<typeof installRlsPoolHook>[0], logger, { observation: grant });
  if (runtime.router?.stack) {
    // Names join the templates THIS process registered, not a re-scan of the source dirs.
    // Fix round 3: middlewares registered with a method are router layers too — only FILE routes name a request.
    setRouteTemplates(routesFromRouter(runtime.router, filePatternFilter()).map((r) => r.pattern));
  }
  const registryOut = env[RLS_RUNTIME_REGISTRY_OUT_ENV];
  if (registryOut) {
    // R-3: runtime registry producer — what THIS process loaded (router, workflows, jobs, subscribers).
    let doc: unknown;
    try {
      const { readAdminCoreRollout } = require("../api/middlewares/admin-core") as typeof import("../api/middlewares/admin-core")
      doc = collectRuntimeSurfaceRegistry({ adminCoreRollout: readAdminCoreRollout(), router: runtime.router, eventBus: runtime.eventBus });
    } catch (error) {
      if (!(error instanceof RuntimeRegistryProducerError)) throw error;
      logger?.error?.("RLS runtime surface registry producer failed", { error: error.message });
      // Named failure in the artefact: the harness reads it as NOT_MEASURED, never as an empty registry.
      doc = { schema: RUNTIME_REGISTRY_SCHEMA, producer_error: { reason: error.reason, files: error.files } };
    }
    mkdirSync(dirname(registryOut), { recursive: true });
    writeFileSync(registryOut, JSON.stringify(doc, null, 2) + "\n", "utf8");
  }
  logger?.info?.("RLS pool hook observation mode", { database, out, registry: registryOut ?? null });
}

/** Output of the runtime registry (outside `sm-1-powierzchnie.d/`, it is not a fragment). */
export const RLS_RUNTIME_REGISTRY_OUT_ENV = "GP_RLS_HOOK_RUNTIME_REGISTRY_OUT";

const startByClient = new WeakMap<object, Promise<void>>();

/**
 * R-1: the single seat of the RLS hook installation; since Story 3.7 it is
 * called on boot by ADR-276 F4 (lazy request-time callers are idempotent no-ops). Observation mode requested ⇒ KU-53.9 guard and
 * observation start ONCE per pool; a refusal is sticky — every later call
 * rejects with the same error, so the process never serves without RLS.
 * Not requested ⇒ the ordinary enforcing hook.
 * Fix round 2: a refused start installs the ORDINARY ENFORCING hook before the
 * refusal propagates (fail-closed) — jobs and subscribers that share the pool
 * never run without RLS after a refusal.
 * Fix round 3: the same holds when the start fails AFTER the observation hook
 * was installed — observation is revoked for that pool, so its hook enforces.
 */
export function ensureRlsPoolHook(
  pgConnection: RawPg | undefined,
  logger: HookLogger | undefined,
  env: Record<string, string | undefined> = process.env,
  runtime: RuntimeHandles = {}
): Promise<void> {
  if (!pgConnection?.client || typeof pgConnection.client !== "object") return Promise.resolve();
  if (!isRlsObservationModeRequested(env)) {
    installRlsPoolHook(pgConnection as Parameters<typeof installRlsPoolHook>[0], logger);
    return Promise.resolve();
  }
  const key = pgConnection.client as object;
  let started = startByClient.get(key);
  if (!started) {
    started = startRlsObservationMode(pgConnection, logger, env, runtime).catch((error) => {
      // Fix round 3: the start may fail AFTER the observation hook was installed
      // (registry/fragment write) — revoke observation so the installed hook enforces.
      revokeRlsObservationMode(pgConnection);
      installRlsPoolHook(pgConnection as Parameters<typeof installRlsPoolHook>[0], logger);
      throw error;
    });
    startByClient.set(key, started);
    startKeys.add(key);
  }
  return started;
}

/** Testing only. */
export function _resetObservationStarts(): void {
  for (const k of [...startKeys]) startByClient.delete(k);
  startKeys.clear();
}
const startKeys = new Set<object>();
