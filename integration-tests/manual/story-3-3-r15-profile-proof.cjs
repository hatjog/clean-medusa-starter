const assert = require('node:assert/strict')
const { randomUUID } = require('node:crypto')
const { Client } = require('pg')
const { sellerPlan, refresh } = require('./story-3-3-r15-refresh-pg-profile.cjs')

async function main() {
  const name = 'gp_story_seller_' + randomUUID().replaceAll('-', '').slice(0, 16) + '_pg_test'
  const url = new URL(process.env.GP_MERCUR_DATABASE_URL); url.pathname = '/postgres'
  const admin = new Client({ connectionString: url.href })
  const own = new URL(url); own.pathname = '/' + name
  let created = false
  const checks = []
  const query = async (sql, args) => {
    const client = new Client({ connectionString: own.href })
    try { await client.connect(); return await client.query(sql, args) }
    finally { await client.end() }
  }
  const snapshot = async () => ({
    columns: (await query("SELECT column_name,data_type,is_nullable,column_default FROM information_schema.columns WHERE table_schema='public' AND table_name='seller' ORDER BY ordinal_position")).rows,
    count: (await query('SELECT count(*)::int AS count FROM public.seller')).rows[0].count,
  })
  try {
    await admin.connect()
    await admin.query('CREATE DATABASE "'+name+'" TEMPLATE gp_mercur_pg_test'); created = true
    await query('DROP TABLE public.seller CASCADE')
    await query('CREATE TABLE public.seller(id text PRIMARY KEY,name text,email text,handle text,currency_code text,metadata jsonb)')
    const plan = await sellerPlan()
    await query("UPDATE gp_meta.stack_marker SET stack_role='live' WHERE singleton")
    await assert.rejects(refresh(own.href, plan, true), /GP_PROFILE_MARKER_REFUSED/)
    await query("UPDATE gp_meta.stack_marker SET stack_role='pg_profile' WHERE singleton")
    checks.push('wrong_marker_refused')
    await query('ALTER TABLE seller ALTER COLUMN name TYPE integer USING name::integer')
    await assert.rejects(refresh(own.href, plan, true), /GP_PROFILE_SELLER_TYPE_REFUSED/)
    await query('ALTER TABLE seller ALTER COLUMN name TYPE text USING name::text')
    checks.push('wrong_type_refused')
    await query('ALTER TABLE seller DROP CONSTRAINT seller_pkey')
    await assert.rejects(refresh(own.href, plan, true), /GP_PROFILE_SELLER_PRIMARY_KEY_REFUSED/)
    await query('ALTER TABLE seller ADD CONSTRAINT seller_pkey PRIMARY KEY(id)')
    checks.push('missing_primary_key_refused')
    await query("INSERT INTO seller(id,name,email,handle,currency_code) VALUES('proof','proof','proof@example.test','proof','pln')")
    const before = await snapshot()
    await refresh(own.href, plan, process.env.GP_R15_MUTANT_COMMIT === '1')
    assert.deepEqual(await snapshot(), before)
    checks.push('dry_run_rolled_back_verified_from_new_connection')
    await refresh(own.href, plan, true)
    const after = await snapshot()
    assert.equal(after.count, before.count)
    assert(after.columns.some(c => c.column_name === 'created_at'))
    checks.push('apply_committed_and_rows_preserved')
    await assert.rejects(query("INSERT INTO seller(id,name,email,handle,currency_code,status) VALUES('invalid','invalid','invalid@example.test','invalid','pln','INVALID')"), { code: '23514' })
    await assert.rejects(query("INSERT INTO seller(id,name,email,handle,currency_code) VALUES('another','proof','another@example.test','another','pln')"), { code: '23505' })
    checks.push('canonical_status_check_and_unique_index_enforced')
    await refresh(own.href, plan, true)
    assert.deepEqual(await snapshot(), after)
    checks.push('second_apply_idempotent')
    await query('DROP INDEX public."IDX_seller_handle_unique"')
    await query('CREATE UNIQUE INDEX "IDX_seller_handle_unique" ON public.seller(email) WHERE deleted_at IS NULL')
    await assert.rejects(refresh(own.href, plan, true), /GP_PROFILE_SELLER_INDEX_REFUSED/)
    checks.push('wrong_named_index_refused')
    console.log(JSON.stringify({ status: 'PASS', database: name, checks }, null, 2))
  } finally {
    if (created) await admin.query('DROP DATABASE "'+name+'"')
    await admin.end()
  }
}
main().catch(error => { console.error('PROFILE_PROOF_FAIL: '+(error.code || error.name)); process.exitCode = 1 })
