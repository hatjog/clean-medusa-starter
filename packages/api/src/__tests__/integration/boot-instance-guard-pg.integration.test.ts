/**
 * v1.17.0 Story 1.3 (AD-75, R-11/R-12): the boot guard on the REAL start path
 * — `register()` of the root `instrumentation.ts` (what `medusa start` and the
 * `start` child of `medusa develop` call first) — against a real `*_test`
 * database of the gp-test stack. The suite creates and drops its own database.
 *
 * Run: pnpm run test:integration:boot-instance-guard-pg
 * (DATABASE_URL=postgres://postgres@127.0.0.1:55432/<any>_test).
 */
import { Client } from "pg";

import { register } from "../../../../../instrumentation";

const BASE = process.env.DATABASE_URL ?? "";
const PROBE_DB = "gp_story_1_3_boot_guard_test";

function urlFor(database: string): string {
  const u = new URL(BASE);
  u.pathname = `/${database}`;
  return u.toString();
}

async function sql(database: string, text: string): Promise<void> {
  const c = new Client({ connectionString: urlFor(database) });
  await c.connect();
  try {
    await c.query(text);
  } finally {
    await c.end();
  }
}

function runRegister(env: Record<string, string | undefined>): { exitCode: number | null; stderr: string } {
  const saved = { ...process.env };
  let exitCode: number | null = null;
  const err: string[] = [];
  const exitSpy = jest.spyOn(process, "exit").mockImplementation(((code: number) => {
    exitCode = code;
    return undefined as never;
  }) as never);
  const errSpy = jest.spyOn(process.stderr, "write").mockImplementation(((s: string) => (err.push(String(s)), true)) as never);
  try {
    for (const k of ["DATABASE_URL", "GP_MERCUR_DATABASE_URL", "GP_CORE_DATABASE_URL", "GP_INSTANCE_ID"]) delete process.env[k];
    Object.assign(process.env, env);
    register();
  } finally {
    exitSpy.mockRestore();
    errSpy.mockRestore();
    process.env = saved;
  }
  return { exitCode, stderr: err.join("") };
}

describe("AD-75 boot guard on instrumentation.register() — real *_test database", () => {
  beforeAll(async () => {
    if (!/_test$/.test(new URL(BASE).pathname)) throw new Error("DATABASE_URL must point at a *_test database");
    await sql("postgres", `DROP DATABASE IF EXISTS ${PROBE_DB}`);
    await sql("postgres", `CREATE DATABASE ${PROBE_DB}`);
  });
  afterAll(async () => {
    await sql("postgres", `DROP DATABASE IF EXISTS ${PROBE_DB}`);
  });

  it("no marker + GP_INSTANCE_ID=gp-dev → start (developer stack)", () => {
    const r = runRegister({ DATABASE_URL: urlFor(PROBE_DB), GP_INSTANCE_ID: "gp-dev" });
    expect(r.exitCode).toBeNull();
  });

  it("no marker + GP_INSTANCE_ID=gp-test → refusal BOOT_STACK_MARKER_MISSING", () => {
    const r = runRegister({ DATABASE_URL: urlFor(PROBE_DB), GP_INSTANCE_ID: "gp-test" });
    expect(r.exitCode).toBe(1);
    expect(r.stderr).toContain("backend start REFUSED [BOOT_STACK_MARKER_MISSING]");
  });

  describe("database marked gp-test", () => {
    beforeAll(async () => {
      await sql(
        PROBE_DB,
        "CREATE SCHEMA gp_meta; CREATE TABLE gp_meta.stack_marker (singleton boolean PRIMARY KEY DEFAULT true, stack_role text NOT NULL, instance_id text NOT NULL, bootstrap_id text NOT NULL); " +
          "INSERT INTO gp_meta.stack_marker VALUES (true, 'live', 'gp-test', 'story-1-3-probe')",
      );
    });

    it("negative: GP_INSTANCE_ID=gp-dev on a gp-test database → refusal BOOT_INSTANCE_IDENTITY_MISMATCH", () => {
      const r = runRegister({ DATABASE_URL: urlFor(PROBE_DB), GP_INSTANCE_ID: "gp-dev" });
      expect(r.exitCode).toBe(1);
      expect(r.stderr).toContain("backend start REFUSED [BOOT_INSTANCE_IDENTITY_MISMATCH]");
      expect(r.stderr).toContain("instance_id='gp-test'");
      expect(r.stderr).not.toContain(BASE);
    });

    it("negative (R-21): DATABASE_URL without marker + GP_MERCUR_DATABASE_URL on a gp-test database, gp-dev → refusal", () => {
      const r = runRegister({
        DATABASE_URL: urlFor("postgres"),
        GP_MERCUR_DATABASE_URL: urlFor(PROBE_DB),
        GP_INSTANCE_ID: "gp-dev",
      });
      expect(r.exitCode).toBe(1);
      expect(r.stderr).toContain("GP_MERCUR_DATABASE_URL: gp_meta.stack_marker.instance_id='gp-test'");
    });

    it("negative: GP_INSTANCE_ID unset on a gp-test database → refusal", () => {
      const r = runRegister({ DATABASE_URL: urlFor(PROBE_DB) });
      expect(r.exitCode).toBe(1);
    });

    it("positive: GP_INSTANCE_ID=gp-test on a gp-test database → start", () => {
      const r = runRegister({ DATABASE_URL: urlFor(PROBE_DB), GP_INSTANCE_ID: "gp-test" });
      expect(r.exitCode).toBeNull();
      expect(r.stderr).toBe("");
    });
  });
});
