/**
 * v1.17.0 Story 1.1 (AC1, AC2, AC5; DW-15-391, DW-15-138, E-15).
 *
 * setup.js i global-setup.js są uruchamiane w PROCESIE POTOMNYM z kontrolowanym
 * środowiskiem — test mierzy realną odmowę startu (rc != 0 + nazwana przyczyna),
 * nie wywołanie funkcji.
 */
import { spawnSync } from "node:child_process"
import path from "node:path"

const guard = require("../test-db-guard")

const BACKEND = path.resolve(__dirname, "..", "..")
const T = (db: string) => `postgres://postgres:pw@127.0.0.1:55432/${db}`
const ALL_TEST = {
  DATABASE_URL: T("gp_mercur_test"),
  GP_CORE_DATABASE_URL: T("gp_core_test"),
  GP_MERCUR_DATABASE_URL: T("gp_mercur_test"),
}

function runNode(script: string, env: Record<string, string>) {
  const clean: Record<string, string> = { PATH: process.env.PATH ?? "", HOME: process.env.HOME ?? "" }
  return spawnSync(process.execPath, ["-e", script], {
    cwd: BACKEND,
    env: { ...clean, ...env },
    encoding: "utf8",
    timeout: 60000,
  })
}

const SETUP = `require(${JSON.stringify(path.join(BACKEND, "integration-tests", "setup.js"))})`

describe("setup.js — strażnik trzech URL-i (warstwa 0)", () => {
  it("KU-76.1: DATABASE_URL i GP_CORE_DATABASE_URL nadpisane na dev ⇒ odmowa startu z nazwą obu zmiennych", () => {
    const r = runNode(SETUP, {
      ...ALL_TEST,
      TEST_TYPE: "unit",
      DATABASE_URL: T("gp_mercur_dev"),
      GP_CORE_DATABASE_URL: T("gp_core"),
    })
    expect(r.status).not.toBe(0)
    expect(r.stderr).toContain("DATABASE_URL: TEST_DB_URL_NOT_TEST")
    expect(r.stderr).toContain("GP_CORE_DATABASE_URL: TEST_DB_URL_NOT_TEST")
    expect(r.stderr).not.toContain(":pw@")
  })

  it.each(["GP_CORE_DATABASE_URL", "GP_MERCUR_DATABASE_URL"])(
    "%s na bazie deweloperskiej przy poprawnym DATABASE_URL ⇒ odmowa (luka DW-15-391)",
    (variable) => {
      const r = runNode(SETUP, { ...ALL_TEST, TEST_TYPE: "unit", [variable]: T("gp_mercur") })
      expect(r.status).not.toBe(0)
      expect(r.stderr).toContain(`${variable}: TEST_DB_URL_NOT_TEST`)
    }
  )

  it.each(["GP_CORE_DATABASE_URL", "GP_MERCUR_DATABASE_URL"])(
    "brak %s w test:unit ⇒ odmowa (DW-15-138), nie domyślna baza",
    (variable) => {
      const env: Record<string, string> = { ...ALL_TEST, TEST_TYPE: "unit" }
      delete env[variable]
      const r = runNode(SETUP, env)
      expect(r.status).not.toBe(0)
      expect(r.stderr).toContain(`${variable}: TEST_DB_URL_MISSING`)
    }
  )

  it("kontrola dodatnia: trzy URL-e *_test ⇒ setup.js startuje (rc=0)", () => {
    const r = runNode(SETUP, { ...ALL_TEST, TEST_TYPE: "unit" })
    expect(r.stderr).toBe("")
    expect(r.status).toBe(0)
  })
})

describe("global-setup.js — profil PG bez env nie kończy się exit 0 (AC5)", () => {
  const GLOBAL = `require(${JSON.stringify(
    path.join(BACKEND, "integration-tests", "global-setup.js")
  )})().then(()=>process.exit(0),(e)=>{console.error(String(e&&e.message));process.exit(1)})`

  it("profil -pg bez żadnej zmiennej bazy ⇒ rc=1 z nazwaną przyczyną (nie cichy skip)", () => {
    const r = runNode(GLOBAL, { TEST_TYPE: "replay-guard-pg" })
    expect(r.status).toBe(1)
    expect(r.stderr).toContain("TEST_DB_URL_MISSING")
  })

  it("profil nie-PG nie łączy się z bazą w globalSetup", () => {
    const r = runNode(GLOBAL, { TEST_TYPE: "unit" })
    expect(r.status).toBe(0)
  })
})

describe("evaluateStackMarker — macierz rola × znacznik (lustro env-guard.ts)", () => {
  it.each([
    ["pg_profile", { stack_role: "pg_profile", instance_id: "gp-test" }, true, undefined],
    ["pg_profile", { stack_role: "live", instance_id: "gp-test" }, false, "STACK_ROLE_MISMATCH"],
    ["live", { stack_role: "pg_profile", instance_id: "gp-test" }, false, "STACK_ROLE_MISMATCH"],
    ["pg_profile", null, false, "STACK_MARKER_MISSING"],
    ["live", null, false, "STACK_MARKER_MISSING"],
  ])("%s na %j ⇒ allowed=%s %s", (expected, marker, allowed, code) => {
    const v = guard.evaluateStackMarker(expected, marker)
    expect(v.allowed).toBe(allowed)
    if (code) expect(v.code).toBe(code)
  })

  it("readStackMarker: brak tabeli (42P01) albo schematu (3F000) = brak znacznika", async () => {
    for (const code of ["42P01", "3F000"]) {
      const client = { query: async () => { throw Object.assign(new Error("x"), { code }) } }
      await expect(guard.readStackMarker(client)).resolves.toBeNull()
    }
    const other = { query: async () => { throw Object.assign(new Error("conn"), { code: "08006" }) } }
    await expect(guard.readStackMarker(other)).rejects.toThrow("conn")
  })
})
