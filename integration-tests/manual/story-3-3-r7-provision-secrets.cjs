/** Uruchamia operator po migracji ról. Sekrety tylko z env, żadnego URI w logu. */
const assert = require('node:assert/strict');
require('ts-node').register({ transpileOnly: true });
const { Client } = require('pg');
const { auditModulePoolRole } = require('../../packages/api/src/lib/boot/module-pool-role-guard');

async function main() {
  for (const name of ['GP_WORKFLOW_ENGINE_DATABASE_PASSWORD','GP_AUTH_IDENTITY_DATABASE_PASSWORD']) {
    assert(process.env[name]?.trim(), `${name} is required from the secret store`);
  }
  const c = new Client({ connectionString: process.env.DATABASE_URL });
  try {
    await c.connect();
    const r = await c.query("SELECT instance_id, stack_role FROM gp_meta.stack_marker WHERE singleton");
    assert.equal(r.rows[0]?.instance_id, process.env.GP_INSTANCE_ID);
    assert.equal(r.rows[0]?.stack_role, 'live');
    await c.query('BEGIN');
    for (const [role, variable] of [['gp_workflow_engine','GP_WORKFLOW_ENGINE_DATABASE_PASSWORD'],['gp_auth_identity','GP_AUTH_IDENTITY_DATABASE_PASSWORD']]) {
      await c.query(`SET LOCAL ROLE ${role}`);
      const errors = await auditModulePoolRole(c, role);
      await c.query('RESET ROLE');
      assert.deepEqual(errors, [], `${role}: matrix refused`);
      const sql = (await c.query("SELECT format('ALTER ROLE %I PASSWORD %L', $1::text, $2::text) AS sql", [role, process.env[variable]])).rows[0].sql;
      await c.query(sql);
    }
    await c.query('COMMIT');
    process.stdout.write('module pool secrets provisioned; matrix verified\n');
  } finally { try { await c.query('ROLLBACK'); } finally { await c.end(); } }
}
main().catch(e => { process.stderr.write(`provision REFUSED: ${e.code || 'verification_failed'}\n`); process.exitCode = 1; });
