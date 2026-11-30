const fs = require('node:fs');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const assert = require('node:assert/strict');
const out = path.resolve('integration-tests/evidence/story-3-3-r7');
const auth = 'packages/api/src/api/middlewares/auth-dedicated-rbac.ts';
const role = 'packages/api/src/lib/boot/module-pool-role-guard.ts';
const mutations = [
  ['refresh-before-authenticate', auth, 'if (!userRoute && !refresh) return next()',
    'if (!userRoute && !(refresh && (req as any).auth_context?.actor_type === "user")) return next()', 'auth-dedicated-rbac'],
  ['encoded-actor-bypass', auth, 'decodeURIComponent(', 'String(', 'auth-dedicated-rbac'],
  ['no-role-adapter', auth, 'if (!authDedicatedPoolConfigured()) return next()', 'if (true) return next()', 'auth-dedicated-rbac'],
  ['redis-engine', 'medusa-config.ts', '@medusajs/medusa/workflow-engine-inmemory', '@medusajs/medusa/workflow-engine-redis', 'dedicated-workflows'],
  ['shared-workflow-pool', 'medusa-config.ts', 'clientUrl: process.env.GP_WORKFLOW_ENGINE_DATABASE_URL', 'connection: undefined', 'dedicated-workflows'],
  ['column-grants-ignored', role, 'const equal = (key: string, expected: string[]) => {',
    'const equal = (key: string, expected: string[]) => { if (["columns", "column_grants"].includes(key)) return;', 'module-pool-role-guard'],
  ['relation-privileges-collapsed', role, 'const equal = (key: string, expected: string[]) => {',
    'const equal = (key: string, expected: string[]) => { if (key === "tables") { s[key] = s[key].map((x: string) => x.split(":")[0]); expected = expected.map(x => x.split(":")[0]); }', 'module-pool-role-guard'],
];
const results = [];
for (const [name, file, before, after, pattern] of mutations) {
  const original = fs.readFileSync(file);
  assert(original.toString().includes(before), `${name}: mutation anchor missing`);
  try {
    fs.writeFileSync(file, original.toString().replace(before, after));
    const json = path.join(out, `mutant-${name}.json`);
    const r = spawnSync('pnpm', ['run', 'test:unit', pattern, '--json', `--outputFile=${json}`], { encoding: 'utf8', env: process.env, timeout: 180000 });
    fs.writeFileSync(path.join(out, `mutant-${name}.log`), (r.stdout || '') + (r.stderr || ''));
    assert(r.status !== 0 && r.status !== null, `${name}: mutant must be red`);
    const report = JSON.parse(fs.readFileSync(json, 'utf8'));
    const red = report.testResults.flatMap(s => s.assertionResults.filter(t => t.status === 'failed').map(t => t.fullName)).sort();
    assert(red.length > 0, `${name}: expected assertions, not a suite load error`);
    results.push({ name, rc: r.status, red_names: red });
    process.stdout.write(`${name}: RED (${red.length})\n`);
  } finally { fs.writeFileSync(file, original); }
}
fs.writeFileSync(path.join(out, 'mutants.json'), JSON.stringify({ all_refused: true, results }, null, 2) + '\n');
