// Manual PostgreSQL verification for the main session in its gp-test window.
const assert = require("node:assert/strict")
const fs = require("node:fs")
const path = require("node:path")
const knex = require("knex")
const {
  installRlsPoolHook, readAuthUserRbacRolesWithoutMarketContext,
  readActiveAdminMarketGrantWithoutMarketContext,
} = require("../../packages/api/src/lib/rls-pool-hook.ts")
const { findActiveGrant, listActiveGrantsForActor, __resetCapabilityCache } = require("../../packages/api/src/lib/capability-grants-repo.ts")

async function main() {
  assert.ok(process.env.GP_R4_EVIDENCE, "GP_R4_EVIDENCE required")
  const out = path.resolve(process.env.GP_R4_EVIDENCE, "r4-pg-result.json")
  fs.mkdirSync(path.dirname(out), { recursive: true })
  const url = new URL(process.env.DATABASE_URL)
  assert.equal(process.env.GP_INSTANCE_ID, "gp-test")
  assert.ok(url.pathname.endsWith("_test"))
  assert.equal(url.port, "55432")
  assert.ok(["localhost", "127.0.0.1"].includes(url.hostname))
  const schema = "story_3_3_r4_" + process.pid
  const setup = knex({ client: "pg", connection: process.env.DATABASE_URL })
  const db = knex({ client: "pg", connection: process.env.DATABASE_URL, searchPath: [schema], pool: { min: 0, max: 2 } })
  const cases = []
  let created = false
  try {
    assert.ok((await setup.raw("SELECT current_database() AS db")).rows[0].db.endsWith("_test"))
    await setup.raw("CREATE SCHEMA ??", [schema])
    created = true
    for (const table of ["user", "rbac_role"]) {
      await setup.raw("CREATE TABLE ??.?? (id text PRIMARY KEY, deleted_at timestamptz)", [schema, table])
    }
    await setup.raw("CREATE TABLE ??.user_rbac_role (id text PRIMARY KEY, user_id text, rbac_role_id text, deleted_at timestamptz)", [schema])
    await setup.raw("CREATE TABLE ??.admin_capability_grants (actor_id text, capability text, revoked_at timestamptz)", [schema])
    await setup.raw("CREATE TABLE ??.admin_market_grants (admin_user_id text, market_id text, revoked_at timestamptz)", [schema])
    await setup.raw("GRANT USAGE ON SCHEMA ?? TO medusa_store", [schema])
    await setup.raw("GRANT SELECT ON ALL TABLES IN SCHEMA ?? TO medusa_store", [schema])
    await setup.withSchema(schema).table("user").insert([{ id: "actor_a" }, { id: "actor_b" }])
    await setup.withSchema(schema).table("rbac_role").insert([{ id: "role_a" }, { id: "role_b" }])
    await setup.withSchema(schema).table("user_rbac_role").insert([
      { id: "link_a", user_id: "actor_a", rbac_role_id: "role_a" },
      { id: "link_b", user_id: "actor_b", rbac_role_id: "role_b" },
    ])
    await setup.withSchema(schema).table("admin_capability_grants").insert([
      { actor_id: "actor_a", capability: "alerts.read" }, { actor_id: "actor_b", capability: "__super_admin__" },
    ])
    await setup.withSchema(schema).table("admin_market_grants").insert([
      { admin_user_id: "actor_a", market_id: "market_a" }, { admin_user_id: "actor_b", market_id: "market_b" },
    ])
    installRlsPoolHook(db)
    assert.deepEqual(await readAuthUserRbacRolesWithoutMarketContext(db, "actor_a"), ["role_a"])
    assert.deepEqual(await readAuthUserRbacRolesWithoutMarketContext(db, "actor_b"), ["role_b"])
    assert.deepEqual(await readAuthUserRbacRolesWithoutMarketContext(db, "missing_actor"), [])
    cases.push("role_actor_isolation", "missing_actor_has_no_roles")
    for (const [table, id] of [["user", "actor_a"], ["user_rbac_role", "link_a"], ["rbac_role", "role_a"]]) {
      await setup.withSchema(schema).table(table).where({ id }).update({ deleted_at: setup.fn.now() })
      assert.deepEqual(await readAuthUserRbacRolesWithoutMarketContext(db, "actor_a"), [])
      assert.deepEqual(await readAuthUserRbacRolesWithoutMarketContext(db, "actor_b"), ["role_b"])
      await setup.withSchema(schema).table(table).where({ id }).update({ deleted_at: null })
      cases.push("soft_delete_" + table)
    }
    __resetCapabilityCache()
    assert.equal(await findActiveGrant(db, "actor_a", "alerts.read"), true)
    assert.equal(await findActiveGrant(db, "actor_a", "policy.bypass"), false)
    assert.equal(await findActiveGrant(db, "actor_b", "policy.bypass"), true)
    assert.deepEqual(await listActiveGrantsForActor(db, "actor_a"), ["alerts.read"])
    cases.push("exact_capability", "other_capability_denied", "super_admin", "actor_only_capability_list")
    assert.equal(await readActiveAdminMarketGrantWithoutMarketContext(db, "actor_a", "market_a"), true)
    assert.equal(await readActiveAdminMarketGrantWithoutMarketContext(db, "actor_a", "market_b"), false)
    cases.push("exact_market", "other_actor_market_denied")
    await setup.withSchema(schema).table("admin_capability_grants").where({ actor_id: "actor_a" }).update({ revoked_at: setup.fn.now() })
    await setup.withSchema(schema).table("admin_market_grants").where({ admin_user_id: "actor_a" }).update({ revoked_at: setup.fn.now() })
    __resetCapabilityCache()
    assert.equal(await findActiveGrant(db, "actor_a", "alerts.read"), false)
    assert.equal(await readActiveAdminMarketGrantWithoutMarketContext(db, "actor_a", "market_a"), false)
    cases.push("revoked_capability_denied", "revoked_market_denied")
    await assert.rejects(db.client.acquireConnection(), { error_code: "GP_RLS_MARKET_CONTEXT_REQUIRED" })
    cases.push("unrelated_acquire_denied")
  } finally {
    try { await db.destroy() }
    finally {
      try { if (created) await setup.raw("DROP SCHEMA ?? CASCADE", [schema]) }
      finally { await setup.destroy() }
    }
  }
  const result = { schema: "gp.story-3.3.r4-pg/1", verdict: "PASS", cases }
  fs.writeFileSync(out, JSON.stringify(result, null, 2) + "\n")
  console.log(JSON.stringify(result))
}
main().catch(error => {
  console.error(JSON.stringify({ verdict: "FAIL", code: error.code ?? error.name, detail: "R4 PostgreSQL probe failed; credentials omitted" }))
  process.exitCode = 1
})
