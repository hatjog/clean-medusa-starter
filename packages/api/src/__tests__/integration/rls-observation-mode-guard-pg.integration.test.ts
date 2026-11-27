/**
 * v1.17.0 Story 3.1 (AD-53 rule 2, AD-76, KU-53.9): the observation-mode guard
 * against a REAL `*_test` database of the gp-test stack. The suite creates and
 * drops its own database (pattern: boot-instance-guard-pg.integration.test.ts).
 *
 * Run: pnpm run test:integration:rls-observation-mode-guard-pg
 * (DATABASE_URL=postgres://<user>@127.0.0.1:55432/<any>_test).
 */
import { Client } from "pg";

import {
  RLS_OBSERVATION_MODE_ENV,
  RLS_OBSERVATION_OUT_ENV,
  RlsObservationRecorder,
  assertRlsObservationModeAllowed,
} from "../../lib/rls-pool-hook";

const BASE = process.env.DATABASE_URL ?? "";
const PROBE_DB = "gp_story_3_1_observation_guard_test";
const ENV = { [RLS_OBSERVATION_MODE_ENV]: "1", [RLS_OBSERVATION_OUT_ENV]: "/dev/null" };

function urlFor(database: string): string {
  const u = new URL(BASE);
  u.pathname = `/${database}`;
  return u.toString();
}

async function withClient<T>(database: string, fn: (c: Client) => Promise<T>): Promise<T> {
  const c = new Client({ connectionString: urlFor(database) });
  await c.connect();
  try {
    return await fn(c);
  } finally {
    await c.end();
  }
}

const sql = (database: string, text: string) => withClient(database, (c) => c.query(text).then(() => undefined));

async function guard(database: string, env: Record<string, string> = ENV): Promise<string> {
  return withClient(database, async (c) => {
    try {
      await assertRlsObservationModeAllowed((q) => c.query(q), env, new RlsObservationRecorder());
      return "allowed";
    } catch (e) {
      return `${(e as { error_code?: string }).error_code}:${(e as { reason?: string }).reason}`;
    }
  });
}

const MARKER_DDL = (role: string) =>
  "DROP SCHEMA IF EXISTS gp_meta CASCADE; CREATE SCHEMA gp_meta; " +
  "CREATE TABLE gp_meta.stack_marker (singleton boolean PRIMARY KEY DEFAULT true, stack_role text NOT NULL, instance_id text NOT NULL, bootstrap_id text NOT NULL); " +
  `INSERT INTO gp_meta.stack_marker VALUES (true, '${role}', 'gp-test', 'story-3-1-probe')`;

describe("KU-53.9 observation-mode guard — real *_test database", () => {
  beforeAll(async () => {
    if (!/_test$/.test(new URL(BASE).pathname)) throw new Error("DATABASE_URL must point at a *_test database");
    await sql("postgres", `DROP DATABASE IF EXISTS ${PROBE_DB}`);
    await sql("postgres", `CREATE DATABASE ${PROBE_DB}`);
  });
  afterAll(async () => {
    await sql("postgres", `DROP DATABASE IF EXISTS ${PROBE_DB}`);
  });

  it("no marker → refused (stack_marker_missing)", async () => {
    expect(await guard(PROBE_DB)).toBe("GP_RLS_OBSERVATION_MODE_REFUSED:stack_marker_missing");
  });

  it("negative marker pg_profile → refused (stack_role_not_live)", async () => {
    await sql(PROBE_DB, MARKER_DDL("pg_profile"));
    expect(await guard(PROBE_DB)).toBe("GP_RLS_OBSERVATION_MODE_REFUSED:stack_role_not_live");
  });

  it("positive marker live but no flag → refused (flag_missing)", async () => {
    await sql(PROBE_DB, MARKER_DDL("live"));
    expect(await guard(PROBE_DB, {})).toBe("GP_RLS_OBSERVATION_MODE_REFUSED:flag_missing");
  });

  // A database NOT named *_test (database_not_test) cannot be opened from this
  // suite at all — the test-db guard of integration-tests/setup.js refuses it;
  // that branch is covered by rls-pool-hook.observation-mode.unit.spec.ts.

  it("positive control: *_test + live marker + flag → allowed", async () => {
    await sql(PROBE_DB, MARKER_DDL("live"));
    expect(await guard(PROBE_DB)).toBe("allowed");
  });
});
