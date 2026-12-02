/** 10.3 r3: real migration + global UNIQUE(name) + FORCE RLS, own schema, ROLLBACK.
 * NEEDS-LIVE-RUN by main session. Requires a marked pg_profile *_test database.
 */
require("ts-node/register/transpile-only")
const assert = require("node:assert/strict")
const knex = require("knex")
const { assertAllDatabaseUrlsAreTest, evaluateStackMarker, readStackMarker } = require("../test-db-guard")
const { Migration20261202103000 } = require("../../packages/api/src/modules/vendor-customer-groups/migrations/Migration20261202103000")
const { technicalGroupName, publicGroup, ownedGroup } = require("../../packages/api/src/lib/vendor-customer-groups")

async function main() {
  assertAllDatabaseUrlsAreTest(process.env, "story-10-3-customer-group-link-pg")
  const db = knex({ client: "pg", connection: process.env.DATABASE_URL, pool: { min: 0, max: 1 } })
  const schema = "s103_" + require("node:crypto").randomBytes(8).toString("hex")
  const rollback = new Error("ROLLBACK_OK")
  try {
    const marker = await readStackMarker({ query: (sql) => db.raw(sql) })
    const verdict = evaluateStackMarker("pg_profile", marker)
    assert.equal(verdict.allowed, true, verdict.code)
    assert.equal(marker.instance_id, process.env.GP_INSTANCE_ID)
    try {
      await db.transaction(async (trx) => {
        await trx.raw(`CREATE SCHEMA "${schema}"`)
        await trx.raw(`SET LOCAL search_path TO "${schema}", public`)
        await trx.raw("CREATE TABLE seller (id text PRIMARY KEY, metadata jsonb, deleted_at timestamptz)")
        await trx.raw("CREATE TABLE customer_group (id text PRIMARY KEY, name text NOT NULL, metadata jsonb, created_at timestamptz DEFAULT now(), updated_at timestamptz DEFAULT now(), deleted_at timestamptz)")
        await trx.raw("CREATE UNIQUE INDEX global_group_name ON customer_group(name) WHERE deleted_at IS NULL")
        await trx.raw("INSERT INTO seller(id,metadata) VALUES (?,?::jsonb),(?,?::jsonb)",
          ["sel_a", JSON.stringify({ gp: { market_id: "bonbeauty" } }), "sel_b", JSON.stringify({ gp: { market_id: "testmarketb" } })])
        await trx.raw("INSERT INTO customer_group(id,name,metadata) VALUES (?,?,?::jsonb)", ["legacy", "VIP", JSON.stringify({ seller_id: "sel_a" })])
        const statements = []
        const migration = Object.create(Migration20261202103000.prototype)
        migration.addSql = (sql) => statements.push(sql)
        await migration.up()
        for (const sql of statements) await trx.raw(sql)
        const legacy = (await trx.raw("SELECT * FROM customer_group WHERE id = 'legacy'")).rows[0]
        assert.equal(legacy.name, technicalGroupName("sel_a", "VIP"))
        assert.equal(legacy.metadata.seller_id, undefined)
        await trx.raw("INSERT INTO customer_group(id,name) VALUES (?,?)", ["other", technicalGroupName("sel_b", "VIP")])
        await trx.raw("INSERT INTO gp_seller_customer_group(id,seller_id,customer_group_id,market_id) VALUES (?,?,?,?)", ["link_b", "sel_b", "other", "testmarketb"])
        const rows = (await trx.raw("SELECT name FROM customer_group")).rows
        assert.equal(new Set(rows.map((g) => g.name)).size, 2)
        assert.equal(publicGroup(legacy, "sel_a").name, "VIP")
        await trx.raw(`GRANT USAGE ON SCHEMA "${schema}" TO medusa_store`)
        await trx.raw("GRANT SELECT ON customer_group TO medusa_store")
        await trx.raw("SET LOCAL ROLE medusa_store")
        await trx.raw("SELECT set_config('app.gp_market_id', 'bonbeauty', true)")
        assert.equal((await trx.raw("SELECT * FROM gp_seller_customer_group")).rows.length, 1)
        assert.equal((await ownedGroup(trx, "sel_a", "bonbeauty", "legacy")).id, "legacy")
        assert.equal(await ownedGroup(trx, "sel_a", "bonbeauty", "other"), undefined)
        assert.equal(await ownedGroup(trx, "sel_a", "bonbeauty", "absent"), undefined)
        await trx.raw("SAVEPOINT foreign_write")
        await assert.rejects(async () => await trx.raw("INSERT INTO gp_seller_customer_group(id,seller_id,customer_group_id,market_id) VALUES ('bad','sel_b','other','testmarketb')"), { code: "42501" })
        await trx.raw("ROLLBACK TO SAVEPOINT foreign_write")
        await trx.raw("SELECT set_config('app.gp_market_id', 'testmarketb', true)")
        assert.equal((await ownedGroup(trx, "sel_b", "testmarketb", "other")).id, "other")
        assert.equal(await ownedGroup(trx, "sel_b", "testmarketb", "legacy"), undefined)
        throw rollback
      })
    } catch (error) { if (error !== rollback) throw error }
    console.log(JSON.stringify({ verdict: "PASS", checks: ["source_migration", "r2_backfill", "global_unique_same_display_name", "seller_market_link", "rls_foreign_write_denied", "foreign_equals_absent"], rolled_back: true }))
  } finally { await db.destroy() }
}
main().catch((error) => { console.error(JSON.stringify({ verdict: "FAIL", code: error.code ?? null, message: error.message?.replace(/postgres(?:ql)?:\/\/[^\s]+/g, "[redacted]") })); process.exitCode = 1 })
