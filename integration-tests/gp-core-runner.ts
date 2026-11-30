/** ADR-276 R2(f): wejście dostępne wyłącznie dla natywnego runnera testów. */
import { createHash } from "node:crypto"
import { ModulesSdkUtils } from "@medusajs/framework/utils"
import { registerCoreBootPhases } from "../packages/api/src/lib/boot/register-core-boot-phases"
import { checkBootInstanceIdentity } from "../packages/api/src/lib/boot/instance-identity-guard"
import { marketContextCache } from "../packages/api/src/loaders/market-context-cache"

const { assertAllDatabaseUrlsAreTest } = require("./test-db-guard")


const POOLS = [
  ["GP_WORKFLOW_ENGINE_DATABASE_URL", "gp_workflow_engine", "GP_WORKFLOW_ENGINE_DATABASE_PASSWORD"],
  ["GP_AUTH_IDENTITY_DATABASE_URL", "gp_auth_identity", "GP_AUTH_IDENTITY_DATABASE_PASSWORD"],
] as const
const MARKER_SQL = `SELECT instance_id, stack_role, current_database() AS database,
 current_user AS login_role, (SELECT pg_get_userbyid(datdba) FROM pg_database
 WHERE datname=current_database()) AS database_owner FROM gp_meta.stack_marker WHERE singleton`

/** Kopia jawnego pg_profile; nigdy kasowanie istniejącej bazy o podanej nazwie. */
export async function beginRunnerSession(config: { clientUrl: string; dbName: string }, overrides: Record<string, string> = {},
  dependencies: { Client: any; guard: typeof checkBootInstanceIdentity } = {
    Client: require("pg").Client, guard: checkBootInstanceIdentity,
  }): Promise<{ ownedDatabase: string; ownedDatabases: string[]; cleanup: () => Promise<void>; restore: () => void }> {
  const previous = new Map<string, string | undefined>()
  const set = (key: string, value: string | undefined) => {
    if (!previous.has(key)) previous.set(key, process.env[key])
    if (value === undefined) delete process.env[key]; else process.env[key] = value
  }
  const restore = () => { for (const [key, value] of previous) {
    if (value === undefined) delete process.env[key]; else process.env[key] = value
  } }
  const created: string[] = []
  let admin: any
  const identifier = (name: string) => '"' + name.replace(/"/g, '""') + '"'
  try {
    for (const [key, value] of Object.entries(overrides)) set(key, value)
    const owner = new URL(config.clientUrl)
    if (config.dbName.length > 63 || !/^(?:medusa-|gp_story_)[a-z0-9_-]+_test$/.test(config.dbName) || decodeURIComponent(owner.pathname.slice(1)) !== config.dbName) {
      throw new Error("GP_TEST_RUNNER_OWNED_NAME_REQUIRED")
    }
    const template = process.env.GP_TEST_RUNNER_TEMPLATE_DATABASE
    if (!template || !/^[a-z0-9_]+_pg_test$/.test(template) || template === config.dbName) {
      throw new Error("GP_TEST_RUNNER_PG_TEMPLATE_REQUIRED")
    }
    const core = new URL(process.env.GP_CORE_DATABASE_URL!)
    if (!decodeURIComponent(core.pathname).endsWith("_pg_test") || core.hostname !== owner.hostname || (core.port || "5432") !== (owner.port || "5432")) {
      throw new Error("GP_TEST_RUNNER_CORE_PROFILE_REQUIRED")
    }
    const coreDatabase = "gp_story_core_" + createHash("sha256").update(config.dbName).digest("hex").slice(0, 16) + "_test"
    const source = new URL(owner.href); source.pathname = "/" + template
    const readMarker = async (url: string) => {
      const client = new dependencies.Client({ connectionString: url })
      try { await client.connect(); return (await client.query(MARKER_SQL)).rows[0] }
      finally { await client.end() }
    }
    const marker = await readMarker(source.href)
    const coreMarker = await readMarker(core.href)
    if (!marker?.instance_id || marker.stack_role !== "pg_profile" || marker.database !== template ||
        marker.database_owner !== marker.login_role || coreMarker?.stack_role !== "pg_profile" ||
        coreMarker.database_owner !== coreMarker.login_role || coreMarker.login_role !== marker.login_role ||
        coreMarker.instance_id !== marker.instance_id || coreMarker.database !== decodeURIComponent(core.pathname.slice(1)) ||
        (process.env.GP_INSTANCE_ID && process.env.GP_INSTANCE_ID !== marker.instance_id)) {
      throw new Error("GP_TEST_RUNNER_TEMPLATE_MARKER_REFUSED")
    }
    const dedicated = POOLS.map(([variable, role, passwordVariable]) => {
      const password = process.env[passwordVariable]
      if (!password?.trim()) throw new Error(`GP_TEST_RUNNER_SECRET_REQUIRED: ${passwordVariable}`)
      const pool = new URL(owner.href); pool.username = role; pool.password = password
      return [variable, pool.href] as const
    })
    const maintenance = new URL(owner.href); maintenance.pathname = "/postgres"
    admin = new dependencies.Client({ connectionString: maintenance.href }); await admin.connect()
    for (const name of [config.dbName, coreDatabase]) {
      if ((await admin.query("SELECT 1 FROM pg_database WHERE datname=$1", [name])).rows.length) {
        throw new Error("GP_TEST_RUNNER_DATABASE_ALREADY_EXISTS")
      }
    }
    // Bez FORCE i bez kończenia cudzych sesji. Zajęty template daje odmowę PostgreSQL.
    for (const [name, sourceName] of [[config.dbName, template], [coreDatabase, core.pathname.slice(1)]]) {
      await admin.query(`CREATE DATABASE ${identifier(name)} TEMPLATE ${identifier(sourceName)}`)
      created.push(name)
    }
    set("DATABASE_URL", owner.href); set("GP_MERCUR_DATABASE_URL", owner.href)
    const runtimeCore = new URL(core.href); runtimeCore.pathname = "/" + coreDatabase
    set("GP_CORE_DATABASE_URL", runtimeCore.href)
    set("GP_INSTANCE_ID", marker.instance_id)
    for (const [variable, value] of dedicated) set(variable, value)
    assertRunnerDatabase(owner.href)
    const verdict = dependencies.guard(process.env)
    if (!verdict.allowed) throw new Error("GP_TEST_RUNNER_CLONE_POOL_MATRIX_REFUSED")
    return { ownedDatabase: config.dbName, ownedDatabases: [...created], restore, cleanup: async () => {
      const client = new dependencies.Client({ connectionString: maintenance.href })
      let failed = false
      try {
        await client.connect()
        for (const name of [...created].reverse()) {
          try { await client.query(`DROP DATABASE ${identifier(name)}`); created.splice(created.indexOf(name), 1) }
          catch { failed = true }
        }
      } catch { failed = true }
      finally {
        try { await client.end() } catch { failed = true }
        finally { restore() }
      }
      if (failed) throw new Error("GP_TEST_RUNNER_OWNED_CLONE_CLEANUP_FAILED")
    } }
  } catch (error) {
    let cleanupFailed = false
    try {
      for (const name of [...created].reverse()) {
        try { await admin.query(`DROP DATABASE ${identifier(name)}`) }
        catch { cleanupFailed = true }
      }
    } finally { restore() }
    if (cleanupFailed) throw new Error("GP_TEST_RUNNER_OWNED_CLONE_CLEANUP_FAILED")
    // Nie wynoś błędów pg: mogą nieść URI/SQL lub hasła.
    if (String((error as Error).message).startsWith("GP_TEST_RUNNER_")) throw error
    throw new Error("GP_TEST_RUNNER_SESSION_REFUSED")
  } finally { await admin?.end() }
}

export function assertRunnerDatabase(clientUrl: string): void {
  assertAllDatabaseUrlsAreTest({ ...process.env, DATABASE_URL: clientUrl }, "ADR-276 test-utils")
  const owner = new URL(clientUrl)
  for (const variable of ["GP_WORKFLOW_ENGINE_DATABASE_URL", "GP_AUTH_IDENTITY_DATABASE_URL"]) {
    const raw = process.env[variable]
    if (raw === undefined) continue
    const pool = new URL(raw)
    if (pool.hostname !== owner.hostname || (pool.port || "5432") !== (owner.port || "5432") || pool.pathname !== owner.pathname) {
      throw new Error("GP_TEST_RUNNER_POOL_TARGET_REFUSED")
    }
  }
}

export function createRunnerPool(config: { clientUrl: string; schema?: string }): any {
  assertRunnerDatabase(config.clientUrl)
  return ModulesSdkUtils.createPgConnection({ clientUrl: config.clientUrl, schema: config.schema,
    pool: { min: 0, max: 2 } })
}

export function registerRunnerPhases(config: any): void {
  // Natywne fixture stories mogą nie zawierać GP voucher/mapy kanałów. Hook i F3/F4
  // obowiązują nadal; jedynie inicjalizacja cache należącego do GP nie ma konsumenta.
  const hasGp = Array.isArray(config.modules)
    ? config.modules.some((m: any) => m.key === "voucher") : !!config.modules?.voucher
  registerCoreBootPhases(hasGp ? container => marketContextCache.ensureLoaded(container) : async () => {},
    { integrationTestRunner: true })
}
