/**
 * v1.17.0 Story 3.1 (FR-2, AD-53 rule 2, KU-53.9): boot entry of the RLS hook
 * observation mode. Requested only by `GP_RLS_HOOK_OBSERVATION_MODE=1`; the
 * guard in `rls-pool-hook.ts` refuses the start on anything but a `*_test`
 * database with a positive `live` stack marker. Observations are written to
 * `GP_RLS_HOOK_OBSERVATION_OUT` (a fragment of `sm-1-powierzchnie.d/`).
 */
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";

import {
  RLS_OBSERVATION_OUT_ENV,
  RlsObservationRecorder,
  assertRlsObservationModeAllowed,
  installRlsPoolHook,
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

export async function startRlsObservationMode(
  pgConnection: RawPg,
  logger: HookLogger | undefined,
  env: Record<string, string | undefined>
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
  logger?.info?.("RLS pool hook observation mode", { database, out });
}
