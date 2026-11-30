/**
 * v1.17.0 Story 1.3 (AD-75, review R-11/R-12, DW-15-436): instance-identity
 * guard at the EARLIEST start point of GP/backend. Wired from the root
 * `instrumentation.ts` `register()`, which `medusa start` calls before any
 * loader and `medusa develop` reaches through its forked `start` child.
 * `medusa build`, `medusa exec` and jest never call `register()`.
 *
 * Semantics (AD-75):
 *  - a database of the process carries `gp_meta.stack_marker` whose
 *    `instance_id` differs from `GP_INSTANCE_ID` → refuse
 *    (`BOOT_INSTANCE_IDENTITY_MISMATCH`);
 *  - `GP_INSTANCE_ID=gp-test` and a database WITHOUT the marker → refuse
 *    (`BOOT_STACK_MARKER_MISSING`);
 *  - no marker and an instance other than gp-test → start (developer stack).
 *
 * `register()` is not awaited by Medusa, so the marker is read SYNCHRONOUSLY
 * in a child node process (`spawnSync`) — the refusal happens before the
 * server is created, never in a race with it.
 */
import { auditModulePoolRole, MODULE_POOL_AUDIT_SQL } from "./module-pool-role-guard";
import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import path from "node:path";
import yaml from "js-yaml";

export const GP_TEST_INSTANCE_ID = "gp-test";
/**
 * Databases the process uses; unset variables are skipped. A variable whose
 * URL equals DATABASE_URL is read once (as DATABASE_URL). Review R-21:
 * `GP_MERCUR_DATABASE_URL` is used by medusa-config at runtime, so it is
 * guarded by the same marker rule.
 */
export const BOOT_GUARDED_DATABASE_URL_VARIABLES = [
  "DATABASE_URL",
  "GP_MERCUR_DATABASE_URL",
  "GP_CORE_DATABASE_URL",
  "GP_WORKFLOW_ENGINE_DATABASE_URL",
  "GP_AUTH_IDENTITY_DATABASE_URL",
] as const;

/** Guarded (variable, url) pairs of `env`: set, and different from DATABASE_URL. */
export function bootGuardTargets(env: NodeJS.ProcessEnv): { variable: string; url: string }[] {
  const primary = (env["DATABASE_URL"] ?? "").trim();
  return BOOT_GUARDED_DATABASE_URL_VARIABLES.filter((v) => {
    const url = (env[v] ?? "").trim();
    if (url === "") return false;
    return v === "DATABASE_URL" || v === "GP_WORKFLOW_ENGINE_DATABASE_URL" || v === "GP_AUTH_IDENTITY_DATABASE_URL" || url !== primary;
  }).map((variable) => ({ variable, url: env[variable] as string }));
}

export type BootMarkerRead =
  | { variable: string; ok: true; instance_id: string | null; login_role?: string; target?: { database: string; address: string | null; port: number | null; stack_role: string }; pool_errors?: string[] }
  | { variable: string; ok: false; error: string };

export type BootIdentityVerdict =
  | { allowed: true; reason: string }
  | { allowed: false; code: BootRefusalCode; detail: string };

export type BootRefusalCode =
  | "BOOT_INSTANCE_IDENTITY_MISMATCH"
  | "BOOT_STACK_MARKER_MISSING"
  | "BOOT_STACK_MARKER_UNREADABLE"
  | "BOOT_INSTANCE_CONFIG_UNREADABLE"
  | "GP_MODULE_POOL_ROLE_REFUSED";

/** Pure decision over the process identity and the markers read. */
export function evaluateBootInstanceIdentity(
  processInstanceId: string | undefined,
  reads: BootMarkerRead[],
): BootIdentityVerdict {
  const instance = processInstanceId?.trim() || undefined;
  const primary = reads.find(r => r.variable === "DATABASE_URL");
  for (const read of reads) {
    const dedicated = ["GP_WORKFLOW_ENGINE_DATABASE_URL", "GP_AUTH_IDENTITY_DATABASE_URL"].includes(read.variable);
    if (dedicated) {
      const expectedLogin = read.variable === "GP_AUTH_IDENTITY_DATABASE_URL" ? "gp_auth_identity" : "gp_workflow_engine";
      if (!read.ok || read.login_role !== expectedLogin || !Array.isArray(read.pool_errors) || read.pool_errors.length) {
        return { allowed: false, code: "GP_MODULE_POOL_ROLE_REFUSED", detail: `${read.variable}: dedicated pool role matrix refused` };
      }
      if (!primary?.ok || !primary.target || !read.target || !read.instance_id ||
          read.instance_id !== primary.instance_id || JSON.stringify(read.target) !== JSON.stringify(primary.target) ||
          (instance === GP_TEST_INSTANCE_ID && !read.target.database.endsWith("_test"))) {
        return { allowed: false, code: "BOOT_INSTANCE_IDENTITY_MISMATCH", detail: `${read.variable}: dedicated pool target differs from DATABASE_URL` };
      }
    }
    if (!read.ok) {
      if (instance === GP_TEST_INSTANCE_ID) {
        return {
          allowed: false,
          code: "BOOT_STACK_MARKER_UNREADABLE",
          detail: `${read.variable}: gp_meta.stack_marker could not be read (${read.error}); gp-test never starts unverified`,
        };
      }
      continue; // a developer stack: the driver will report its own connection error
    }
    if (read.instance_id !== null && read.instance_id !== instance) {
      return {
        allowed: false,
        code: "BOOT_INSTANCE_IDENTITY_MISMATCH",
        detail:
          `${read.variable}: gp_meta.stack_marker.instance_id='${read.instance_id}' ≠ ` +
          `GP_INSTANCE_ID='${instance ?? "<unset>"}'; the backend refuses to start`,
      };
    }
    if (read.instance_id === null && instance === GP_TEST_INSTANCE_ID) {
      return {
        allowed: false,
        code: "BOOT_STACK_MARKER_MISSING",
        detail: `${read.variable}: GP_INSTANCE_ID=gp-test but the database carries no gp_meta.stack_marker; the backend refuses to start`,
      };
    }
  }
  return { allowed: true, reason: reads.length === 0 ? "no database URL" : "identity consistent" };
}

// Child program: reads the marker of every URL; "no schema/table" = no marker.
const CHILD_PROGRAM = `
const { Client } = require(process.env.GP_BOOT_GUARD_PG);
const targets = JSON.parse(process.env.GP_BOOT_GUARD_TARGETS);
const MODULE_POOL_AUDIT_SQL = process.env.GP_BOOT_GUARD_AUDIT_SQL;
const auditModulePoolRole = ${auditModulePoolRole.toString()};
(async () => {
  const out = [];
  for (const t of targets) {
    const c = new Client({ connectionString: t.url, connectionTimeoutMillis: 5000 });
    try {
      await c.connect();
      const r = await c.query("SELECT instance_id, stack_role, session_user AS login_role, current_database() AS database, inet_server_addr()::text AS address, inet_server_port() AS port FROM gp_meta.stack_marker WHERE singleton");
      const row = r.rows[0];
      const expected = { GP_WORKFLOW_ENGINE_DATABASE_URL: "gp_workflow_engine", GP_AUTH_IDENTITY_DATABASE_URL: "gp_auth_identity" }[t.variable];
      const pool_errors = expected ? await auditModulePoolRole(c, expected, MODULE_POOL_AUDIT_SQL) : undefined;
      out.push({ variable: t.variable, ok: true, instance_id: row ? row.instance_id : null, login_role: row ? row.login_role : undefined,
        target: row ? { database: row.database, address: row.address, port: row.port, stack_role: row.stack_role } : undefined, pool_errors });
    } catch (e) {
      if (e && (e.code === "42P01" || e.code === "3F000")) out.push({ variable: t.variable, ok: true, instance_id: null });
      else out.push({ variable: t.variable, ok: false, error: String((e && e.code) || "connect_failed") });
    } finally {
      try { await c.end(); } catch {}
    }
  }
  process.stdout.write(JSON.stringify(out));
})();
`;

/** Synchronous marker read of every guarded URL of `env` (never prints a URL). */
export function readBootMarkersSync(env: NodeJS.ProcessEnv): BootMarkerRead[] {
  const targets = bootGuardTargets(env);
  if (targets.length === 0) return [];
  const result = spawnSync(process.execPath, ["-e", CHILD_PROGRAM], {
    env: { ...env, GP_BOOT_GUARD_PG: require.resolve("pg"), GP_BOOT_GUARD_AUDIT_SQL: MODULE_POOL_AUDIT_SQL, GP_BOOT_GUARD_TARGETS: JSON.stringify(targets) },
    encoding: "utf8",
    timeout: 30000,
  });
  try {
    return JSON.parse(result.stdout) as BootMarkerRead[];
  } catch {
    return targets.map((t) => ({ variable: t.variable, ok: false as const, error: "guard_child_failed" }));
  }
}

/**
 * The runtime projection uses the same root contract as the market roster:
 * GP_CONFIG_ROOT, otherwise ../config relative to the process working directory.
 * Reading synchronously is intentional: instrumentation.register() is not awaited.
 * A missing implicit projection preserves the existing developer-stack contract;
 * a configured root, unreadable file or malformed identity always refuses boot.
 */
export function checkBootConfigIdentity(env: NodeJS.ProcessEnv): BootIdentityVerdict {
  const instance = env.GP_INSTANCE_ID?.trim();
  if (!instance) return { allowed: true, reason: "no process identity to compare" };
  if (!/^[a-z0-9][a-z0-9_-]{0,63}$/.test(instance)) {
    return { allowed: false, code: "BOOT_INSTANCE_IDENTITY_MISMATCH", detail: "GP_INSTANCE_ID is not a safe instance identifier" };
  }
  const configuredRoot = env.GP_CONFIG_ROOT?.trim();
  const file = path.join(configuredRoot || path.resolve(process.cwd(), "../config"), instance, "instance.yaml");
  let raw: string;
  try {
    raw = readFileSync(file, "utf8");
  } catch (err) {
    if (!configuredRoot && (err as NodeJS.ErrnoException).code === "ENOENT") {
      return { allowed: true, reason: "no implicit runtime configuration" };
    }
    return { allowed: false, code: "BOOT_INSTANCE_CONFIG_UNREADABLE", detail: "instance.yaml cannot be read; the backend refuses to start" };
  }
  let identity: unknown;
  try {
    identity = (yaml.load(raw) as { instance_id?: unknown } | null)?.instance_id;
  } catch {
    return { allowed: false, code: "BOOT_INSTANCE_CONFIG_UNREADABLE", detail: "instance.yaml contains invalid YAML; the backend refuses to start" };
  }
  if (typeof identity !== "string" || !identity.trim()) {
    return { allowed: false, code: "BOOT_INSTANCE_CONFIG_UNREADABLE", detail: "instance.yaml has no instance_id; the backend refuses to start" };
  }
  if (identity !== instance) {
    return {
      allowed: false, code: "BOOT_INSTANCE_IDENTITY_MISMATCH",
      detail: `instance.yaml.instance_id='${identity}' ≠ GP_INSTANCE_ID='${instance}'; the backend refuses to start`,
    };
  }
  return { allowed: true, reason: "configuration identity consistent" };
}

/** Boot entry: checks configuration, then reads database markers and decides. */
export function checkBootInstanceIdentity(
  env: NodeJS.ProcessEnv = process.env,
  read: (env: NodeJS.ProcessEnv) => BootMarkerRead[] = readBootMarkersSync,
): BootIdentityVerdict {
  const configuration = checkBootConfigIdentity(env);
  if (!configuration.allowed) return configuration;
  // LOGIN musi być rolą puli. SET ROLE w parametrach URL właściciela nie
  // zmienia jego session_user i nie jest dopuszczalną tożsamością połączenia.
  for (const [variable, expected] of [
    ["GP_WORKFLOW_ENGINE_DATABASE_URL", "gp_workflow_engine"],
    ["GP_AUTH_IDENTITY_DATABASE_URL", "gp_auth_identity"],
  ]) {
    if (!env[variable]?.trim()) continue;
    try {
      if (decodeURIComponent(new URL(env[variable]!).username) !== expected) throw new Error("pool_login_role");
    } catch {
      return { allowed: false, code: "GP_MODULE_POOL_ROLE_REFUSED", detail: `${variable}: URL must log in as ${expected}` };
    }
  }
  const reads = read(env);
  for (const variable of ["GP_WORKFLOW_ENGINE_DATABASE_URL", "GP_AUTH_IDENTITY_DATABASE_URL"]) {
    if (env[variable]?.trim() && !reads.some(r => r.variable === variable)) {
      return { allowed: false, code: "GP_MODULE_POOL_ROLE_REFUSED", detail: `${variable}: pool was not verified` };
    }
  }
  return evaluateBootInstanceIdentity(env["GP_INSTANCE_ID"], reads);
}

/** Called from `instrumentation.ts`: a refusal ends the process with rc=1. */
export function enforceBootInstanceIdentity(
  env: NodeJS.ProcessEnv = process.env,
  exit: (code: number) => never = process.exit as (code: number) => never,
  stderr: { write(chunk: string): unknown } = process.stderr,
): BootIdentityVerdict {
  const verdict = checkBootInstanceIdentity(env);
  if (!verdict.allowed) {
    stderr.write(`[gp-boot] backend start REFUSED [${verdict.code}]: ${verdict.detail}\n`);
    exit(1);
  }
  return verdict;
}
