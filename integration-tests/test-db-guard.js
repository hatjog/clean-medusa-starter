/**
 * Strażnik bazy testowej — v1.17.0 Story 1.1 (FR-33 T0, AD-76, DW-15-391,
 * DW-15-138). Lustro czystych predykatów `gp-ops/cli/src/env-guard.ts`
 * (`evaluateTestDatabaseUrls`, `evaluateStackMarker`); parytet pilnuje bramka
 * `platform-boot-guards` / `test-db-guard-all-urls`
 * (`_grow/tools/validate_platform_boot_guards.py`).
 *
 * Dwie reguły:
 *  1. WARTOŚĆ każdej z trzech zmiennych (`DATABASE_URL`, `GP_CORE_DATABASE_URL`,
 *     `GP_MERCUR_DATABASE_URL`) musi wskazywać bazę `*_test`; brak wartości
 *     którejkolwiek = odmowa z nazwaną przyczyną. Do v1.16.0 sprawdzana była
 *     tylko `DATABASE_URL` — proces z `GP_CORE_DATABASE_URL` na `gp_core`
 *     startował (luka DW-15-391).
 *  2. Znacznik dodatni `gp_meta.stack_marker` (`stack_role`, `instance_id`)
 *     czytany zaraz po połączeniu, PRZED jakimkolwiek DDL: profil PG startuje
 *     wyłącznie na bazie `pg_profile`; brak znacznika = odmowa (E-15).
 */

const GUARDED_DATABASE_URL_VARIABLES = [
  "DATABASE_URL",
  "GP_CORE_DATABASE_URL",
  "GP_MERCUR_DATABASE_URL",
  "GP_WORKFLOW_ENGINE_DATABASE_URL",
  "GP_AUTH_IDENTITY_DATABASE_URL",
];
const TEST_DATABASE_SUFFIX_RE = /_test$/;
const STACK_ROLES = ["live", "pg_profile"];
const READ_STACK_MARKER_SQL =
  "SELECT stack_role, instance_id FROM gp_meta.stack_marker WHERE singleton";

function redactDatabaseUrl(raw) {
  try {
    const url = new URL(raw);
    const user = decodeURIComponent(url.username) || "<no-user>";
    const database =
      decodeURIComponent(url.pathname).replace(/^\//, "") || "<no-database>";
    return `${user}@${url.hostname || "<no-host>"}:${url.port || "5432"}/${database}`;
  } catch {
    return "<unparseable>";
  }
}

function evaluateTestDatabaseUrls(env) {
  const refusals = [];
  const targets = [];
  for (const variable of GUARDED_DATABASE_URL_VARIABLES) {
    const raw = env[variable];
    // ADR-276: osobne pule są opcjonalne; ustawiony URL zawsze sprawdzamy.
    if (["GP_WORKFLOW_ENGINE_DATABASE_URL", "GP_AUTH_IDENTITY_DATABASE_URL"].includes(variable) && raw === undefined) continue;
    if (typeof raw !== "string" || raw.trim() === "") {
      refusals.push({
        variable,
        code: "TEST_DB_URL_MISSING",
        detail: `${variable} has no value; a missing value is a refusal, never a default`,
      });
      continue;
    }
    let database;
    try {
      const url = new URL(raw);
      if (url.protocol !== "postgres:" && url.protocol !== "postgresql:") {
        throw new Error("scheme");
      }
      database = decodeURIComponent(url.pathname).replace(/^\//, "");
    } catch {
      refusals.push({
        variable,
        code: "TEST_DB_URL_UNPARSEABLE",
        detail: `${variable} is not a parseable postgres:// URL`,
      });
      continue;
    }
    const redacted = redactDatabaseUrl(raw);
    if (!TEST_DATABASE_SUFFIX_RE.test(database)) {
      refusals.push({
        variable,
        code: "TEST_DB_URL_NOT_TEST",
        detail: `${variable} points at '${database || "<none>"}' (${redacted}), which is not a *_test database`,
      });
      continue;
    }
    targets.push({ variable, database, redacted });
  }
  return { allowed: refusals.length === 0, refusals, targets };
}

function evaluateStackMarker(expected, marker) {
  if (!marker || !marker.stack_role || !marker.instance_id) {
    return {
      allowed: false,
      code: "STACK_MARKER_MISSING",
      detail:
        `database carries no gp_meta.stack_marker row (stack_role + instance_id); ` +
        `a ${expected} process refuses to start on an unmarked database — run gp-ops env bootstrap`,
    };
  }
  if (!STACK_ROLES.includes(marker.stack_role)) {
    return {
      allowed: false,
      code: "STACK_ROLE_UNKNOWN",
      detail: `stack_role '${marker.stack_role}' is not one of ${STACK_ROLES.join(", ")}`,
    };
  }
  if (marker.stack_role !== expected) {
    return {
      allowed: false,
      code: "STACK_ROLE_MISMATCH",
      detail:
        `database is marked stack_role='${marker.stack_role}' (instance_id=${marker.instance_id}); ` +
        `a ${expected} process refuses to start on it`,
    };
  }
  return { allowed: true, role: expected, instanceId: marker.instance_id };
}

/** Rzuca nazwaną odmowę, gdy którakolwiek z trzech wartości nie jest bazą `*_test`. */
function assertAllDatabaseUrlsAreTest(env, context) {
  const verdict = evaluateTestDatabaseUrls(env);
  if (!verdict.allowed) {
    const reasons = verdict.refusals
      .map((r) => `${r.variable}: ${r.code} — ${r.detail}`)
      .join("; ");
    throw new Error(
      `[test-db-guard] Odmowa startu (${context}): ${reasons}. ` +
        "Wszystkie trzy URL-e bazy musza wskazywac baze *_test (gp-ops env bootstrap --env test).",
    );
  }
  return verdict;
}

/**
 * Czyta znacznik przez podany klient `pg` (już połączony). Brak tabeli
 * (`42P01`) albo schematu (`3F000`) = brak znacznika, nie błąd techniczny.
 */
async function readStackMarker(client) {
  try {
    const result = await client.query(READ_STACK_MARKER_SQL);
    return result.rows[0] ?? null;
  } catch (error) {
    if (error && (error.code === "42P01" || error.code === "3F000")) return null;
    throw error;
  }
}

module.exports = {
  GUARDED_DATABASE_URL_VARIABLES,
  READ_STACK_MARKER_SQL,
  STACK_ROLES,
  assertAllDatabaseUrlsAreTest,
  evaluateStackMarker,
  evaluateTestDatabaseUrls,
  readStackMarker,
  redactDatabaseUrl,
};
