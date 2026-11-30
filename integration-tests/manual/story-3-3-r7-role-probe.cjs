/** PG wyłącznie *_pg_test. Transakcja cofa role/granty/fikstury także po porażce. */
const fs = require('node:fs');
const path = require('node:path');
const assert = require('node:assert/strict');
require('ts-node').register({ transpileOnly: true });
const { Client } = require('pg');
const { auditModulePoolRole } = require('../../packages/api/src/lib/boot/module-pool-role-guard');
const { MODULE_POOL_ROLES_UP_SQL } = require('../../packages/api/src/migrations/Migration20261130120000ModuleDedicatedPoolRoles');

async function main() {
  assert(!process.env.GP_INSTANCE_ID, 'unset GP_INSTANCE_ID for the PG profile');
  const url = new URL(process.env.DATABASE_URL);
  assert.equal(url.pathname, '/gp_mercur_pg_test');
  const c = new Client({ connectionString: url.href });
  const results = [];
  try {
    await c.connect();
    const marker = await c.query("SELECT stack_role FROM gp_meta.stack_marker WHERE singleton");
    assert.equal(marker.rows[0]?.stack_role, 'pg_profile');
    await c.query('BEGIN');
    await c.query("SELECT pg_advisory_xact_lock(276, 33)");
    assert.equal((await c.query("SELECT rolname FROM pg_roles WHERE rolname IN ('gp_workflow_engine','gp_auth_identity')")).rowCount, 0,
      'test refuses to alter pre-existing pool roles');
    // Minimalne fikstury tylko dla brakujących tabel, cofane wraz z transakcją.
    for (const t of ['workflow_execution', 'auth_identity', 'provider_identity', 'customer']) {
      await c.query(`CREATE TABLE IF NOT EXISTS public.${t} (id text, instance_id text, email text)`);
    }
    await c.query('CREATE SEQUENCE public.gp_r7_probe_sequence');
    await c.query('GRANT SELECT (id) ON public.workflow_execution TO medusa_store, medusa_market_ops');
    await c.query(MODULE_POOL_ROLES_UP_SQL);
    for (const denied of ['medusa_store', 'medusa_market_ops']) {
      await c.query('SAVEPOINT denied');
      await c.query(`SET LOCAL ROLE ${denied}`);
      let code;
      try { await c.query('SELECT id FROM public.workflow_execution'); }
      catch (error) { code = error.code; }
      await c.query('ROLLBACK TO SAVEPOINT denied');
      assert.equal(code, '42501', `${denied} cannot read workflow history`);
      results.push({ role: denied, control: 'workflow-history', status: 'REFUSED' });
    }
    for (const role of ['gp_workflow_engine','gp_auth_identity']) {
      const audit = async () => {
        await c.query(`SET LOCAL ROLE ${role}`);
        try { return await auditModulePoolRole(c, role); }
        finally { await c.query('RESET ROLE'); }
      };
      assert.deepEqual(await audit(), [], `${role}: exact matrix`);
      results.push({ role, control: 'exact-matrix', status: 'PASS' });
      const mutations = [
        'GRANT INSERT ON gp_meta.stack_marker',
        `GRANT TRUNCATE ON public.${role === 'gp_workflow_engine' ? 'workflow_execution' : 'auth_identity'}`,
        'GRANT SELECT (email) ON public.customer',
        'GRANT UPDATE (instance_id) ON gp_meta.stack_marker',
        'GRANT USAGE ON SEQUENCE public.gp_r7_probe_sequence',
        'GRANT CREATE ON SCHEMA public',
        'GRANT CREATE ON SCHEMA pg_catalog',
      ];
      for (const sql of mutations) {
        await c.query('SAVEPOINT mutant');
        await c.query(`${sql} TO ${role}`);
        const errors = await audit();
        assert(errors.length > 0, `${role}: mutant escaped ${sql}`);
        results.push({ role, control: sql, errors, status: 'REFUSED' });
        await c.query('ROLLBACK TO SAVEPOINT mutant');
      }
      await c.query('SAVEPOINT mutant');
      await c.query(`ALTER ROLE ${role} BYPASSRLS`);
      assert((await audit()).includes('role_attributes'));
      await c.query('ROLLBACK TO SAVEPOINT mutant');
      await c.query('SAVEPOINT mutant');
      await c.query(`GRANT ${role} TO medusa_store`);
      assert((await audit()).includes('memberships'));
      await c.query('ROLLBACK TO SAVEPOINT mutant');
      await c.query('SAVEPOINT owned_temp');
      await c.query(`SET LOCAL ROLE ${role}`);
      await c.query('CREATE TEMP TABLE gp_r7_owned_temp (id text)');
      await c.query('RESET ROLE');
      assert((await audit()).includes('owners'), 'temporary relation ownership must refuse too');
      results.push({ role, control: 'temporary-relation-ownership', status: 'REFUSED' });
      await c.query('ROLLBACK TO SAVEPOINT owned_temp');
    }
    await c.query('ROLLBACK');
    assert.equal((await c.query("SELECT rolname FROM pg_roles WHERE rolname IN ('gp_workflow_engine','gp_auth_identity')")).rowCount, 0);
    const out = process.argv[2];
    if (out) { fs.mkdirSync(path.dirname(out), { recursive: true }); fs.writeFileSync(out, JSON.stringify({ status: 'PASS', roles_cleaned: true, results }, null, 2) + '\n'); }
    process.stdout.write('ADR-276 role matrix: PASS; transaction rolled back; roles cleaned\n');
  } finally { try { await c.query('ROLLBACK'); } finally { await c.end(); } }
}
main().catch(e => { process.stderr.write(`role-probe REFUSED: ${e.code || e.message}\n`); process.exitCode = 1; });
