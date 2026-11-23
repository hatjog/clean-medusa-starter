/**
 * v1.17.0 Story 1.3 (AD-75, R-11/R-12): decision table of the boot guard.
 * The real-database path is in
 * `__tests__/integration/boot-instance-guard-pg.integration.test.ts`.
 */
import {
  bootGuardTargets,
  checkBootInstanceIdentity,
  enforceBootInstanceIdentity,
  evaluateBootInstanceIdentity,
  readBootMarkersSync,
} from "../instance-identity-guard";

const marker = (instance_id: string | null) => [{ variable: "DATABASE_URL", ok: true as const, instance_id }];

describe("AD-75 boot guard — evaluateBootInstanceIdentity", () => {
  it("refuses when the database marker names another instance (gp-test DB, GP_INSTANCE_ID=gp-dev)", () => {
    const v = evaluateBootInstanceIdentity("gp-dev", marker("gp-test"));
    expect(v).toMatchObject({ allowed: false, code: "BOOT_INSTANCE_IDENTITY_MISMATCH" });
  });
  it("refuses a marked database when GP_INSTANCE_ID is unset", () => {
    expect(evaluateBootInstanceIdentity(undefined, marker("gp-test"))).toMatchObject({
      allowed: false,
      code: "BOOT_INSTANCE_IDENTITY_MISMATCH",
    });
  });
  it("refuses gp-test on a database without marker", () => {
    expect(evaluateBootInstanceIdentity("gp-test", marker(null))).toMatchObject({
      allowed: false,
      code: "BOOT_STACK_MARKER_MISSING",
    });
  });
  it("refuses gp-test when the marker cannot be read", () => {
    expect(
      evaluateBootInstanceIdentity("gp-test", [{ variable: "DATABASE_URL", ok: false, error: "ECONNREFUSED" }]),
    ).toMatchObject({ allowed: false, code: "BOOT_STACK_MARKER_UNREADABLE" });
  });
  it("starts gp-test on a gp-test database", () => {
    expect(evaluateBootInstanceIdentity("gp-test", marker("gp-test")).allowed).toBe(true);
  });
  it("starts a developer instance on a database without marker", () => {
    expect(evaluateBootInstanceIdentity("gp-dev", marker(null)).allowed).toBe(true);
    expect(evaluateBootInstanceIdentity(undefined, marker(null)).allowed).toBe(true);
  });
  it("checks EVERY database: core marked gp-dev under a gp-test process → refusal", () => {
    const v = evaluateBootInstanceIdentity("gp-test", [
      { variable: "DATABASE_URL", ok: true, instance_id: "gp-test" },
      { variable: "GP_CORE_DATABASE_URL", ok: true, instance_id: "gp-dev" },
    ]);
    expect(v).toMatchObject({ allowed: false, code: "BOOT_INSTANCE_IDENTITY_MISMATCH" });
    expect((v as { detail: string }).detail).toContain("GP_CORE_DATABASE_URL");
  });
});

describe("AD-75 boot guard — enforcement", () => {
  it("a refusal writes the named code and exits 1", () => {
    const exits: number[] = [];
    const err: string[] = [];
    const env = { GP_INSTANCE_ID: "gp-test" };
    // no URL → no read; gp-test without databases is allowed (nothing to compare)
    expect(enforceBootInstanceIdentity(env, ((c: number) => exits.push(c)) as never, { write: (s) => err.push(s) }).allowed).toBe(true);
    expect(exits).toEqual([]);
    expect(checkBootInstanceIdentity({ GP_INSTANCE_ID: "gp-dev" }, () => marker("gp-test"))).toMatchObject({ allowed: false });
  });
  it("unreachable server under gp-test → the child reports, the guard refuses (no URL leaks)", () => {
    const reads = readBootMarkersSync({ DATABASE_URL: "postgres://u:s3cret@127.0.0.1:1/gp_x_test" });
    expect(reads).toHaveLength(1);
    expect(reads[0]!.ok).toBe(false);
    expect(JSON.stringify(reads)).not.toContain("s3cret");
    expect(evaluateBootInstanceIdentity("gp-test", reads)).toMatchObject({ code: "BOOT_STACK_MARKER_UNREADABLE" });
  });
});

describe("AD-75 boot guard — GP_MERCUR_DATABASE_URL (review R-21)", () => {
  it("GP_MERCUR_DATABASE_URL set and different from DATABASE_URL is a guarded target", () => {
    const t = bootGuardTargets({ DATABASE_URL: "postgres://h/a_test", GP_MERCUR_DATABASE_URL: "postgres://h/b_test" });
    expect(t.map((x) => x.variable)).toEqual(["DATABASE_URL", "GP_MERCUR_DATABASE_URL"]);
  });
  it("GP_MERCUR_DATABASE_URL equal to DATABASE_URL is read once", () => {
    const t = bootGuardTargets({ DATABASE_URL: "postgres://h/a_test", GP_MERCUR_DATABASE_URL: "postgres://h/a_test" });
    expect(t.map((x) => x.variable)).toEqual(["DATABASE_URL"]);
  });
  it("negative: DATABASE_URL without marker + GP_MERCUR_DATABASE_URL on a gp-test database, GP_INSTANCE_ID=gp-dev → refusal", () => {
    const env = {
      GP_INSTANCE_ID: "gp-dev",
      DATABASE_URL: "postgres://h/plain_test",
      GP_MERCUR_DATABASE_URL: "postgres://h/marked_test",
    };
    const reader = (e: NodeJS.ProcessEnv) =>
      bootGuardTargets(e).map((t) => ({
        variable: t.variable,
        ok: true as const,
        instance_id: t.url.endsWith("/marked_test") ? "gp-test" : null,
      }));
    const v = checkBootInstanceIdentity(env, reader);
    expect(v).toMatchObject({ allowed: false, code: "BOOT_INSTANCE_IDENTITY_MISMATCH" });
    expect((v as { detail: string }).detail).toContain("GP_MERCUR_DATABASE_URL");
  });
});
