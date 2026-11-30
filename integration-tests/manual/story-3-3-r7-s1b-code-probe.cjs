/** S-1b część statyczna r7. Bez PG/HTTP; nigdy nie wystawia pełnego PASS S-1b. */
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const assert = require('node:assert/strict');
const { spawnSync } = require('node:child_process');
const out = path.resolve(process.argv[2]);
const r = spawnSync(process.execPath, [path.join(__dirname, 'story-3-3-r6-s1b-code-probe.cjs'), out], { encoding: 'utf8' });
assert.equal(r.status, 0, r.stderr);
const doc = JSON.parse(fs.readFileSync(out, 'utf8'));
for (const file of ['medusa-config.ts', 'packages/api/src/lib/boot/module-dedicated-pool-config.ts',
  'packages/api/src/lib/boot/module-pool-role-guard.ts', 'packages/api/src/lib/boot/instance-identity-guard.ts',
  'packages/api/src/migrations/Migration20261130120000ModuleDedicatedPoolRoles.ts']) {
  doc.sources[file] = { sha256: crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex') };
}
const config = fs.readFileSync('medusa-config.ts', 'utf8');
for (const required of ['clientUrl: process.env.GP_AUTH_IDENTITY_DATABASE_URL', 'clientUrl: process.env.GP_WORKFLOW_ENGINE_DATABASE_URL',
  '@medusajs/medusa/workflow-engine-inmemory', 'assertCoreModulePools(config, useDedicatedPools, process.env)']) {
  assert(config.includes(required), required);
}
const audit = fs.readFileSync('packages/api/src/lib/boot/module-pool-role-guard.ts', 'utf8');
for (const required of ['aclexplode(a.attacl)', 'has_table_privilege(current_user, c.oid, p)',
  'has_column_privilege(current_user, a.attrelid, a.attnum, p)', 'has_sequence_privilege(current_user, c.oid, p)']) assert(audit.includes(required), required);
doc.schema = 'gp.adr276.s1b-code-probe/1';
doc.round = 7;
doc.static_status = 'PASS';
doc.status = 'NEEDS-LIVE-RUN';
doc.pool_guard_tests = 'integration-tests/evidence/story-3-3-r7/role-pg.json';
doc.runtime_tests = { modes: ['start','develop','worker','exec','medusaIntegrationTestRunner'],
  runner_cases_required: 2, split_required: ['server','worker'], measured_cases: 0 };
doc.conclusion = 'Static source and native unit/transactional PG checks delivered. Live S-1b is unmeasured: r8 must provide boot/runner patches and the phase/query/event collector. No boot table/link/event evidence is inferred from source or from these hashes.';
fs.writeFileSync(out, JSON.stringify(doc, null, 2) + '\n');
console.log('S-1b r7 static assertions PASS; full S-1b NEEDS-LIVE-RUN');
