// Run from GP/backend: node integration-tests/evidence/story-4-3-r3/cli-exit/probe.cjs
// --mutant-exit-zero changes only the compiled fixture and must fail this probe.
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const cp = require('node:child_process');
const crypto = require('node:crypto');
const ts = require(path.join(process.cwd(), 'node_modules/typescript'));
const root = fs.mkdtempSync(path.join(os.tmpdir(), 'gp43-cli-exit-'));
const fixture = path.join(root, 'project');
const mutant = process.argv.includes('--mutant-exit-zero');
const guard = path.join(process.cwd(), 'packages/api/src/lib/boot/instance-identity-guard.ts');
const source = fs.readFileSync(guard, 'utf8');
const instrumentation = fs.readFileSync(path.join(process.cwd(), 'instrumentation.ts'), 'utf8');
const compiledSource = mutant ? source.replace('    exit(1);', '    exit(0);') : source;
if (mutant && compiledSource === source) throw new Error('mutant target missing');
const result = {
  mutant,
  guard_sha256: crypto.createHash('sha256').update(source).digest('hex'),
  instrumentation_sha256: crypto.createHash('sha256').update(instrumentation).digest('hex'),
  note: 'Fresh isolated project, no .env, no real DB connection, config mismatch refuses before listener; --port 0 is never reached.',
  cases: [],
};
try {
  fs.mkdirSync(fixture);
  fs.symlinkSync(path.join(process.cwd(), 'node_modules'), path.join(fixture, 'node_modules'), 'dir');
  fs.writeFileSync(path.join(fixture, 'package.json'), JSON.stringify({ name: 'gp43-cli-exit-fixture', version: '1.0.0', dependencies: { '@medusajs/medusa': '2.14.2' } }));
  fs.writeFileSync(path.join(fixture, 'medusa-config.js'), 'module.exports = { projectConfig: { databaseUrl: "postgres://unused@127.0.0.1:1/unused_test", http: { storeCors: "", adminCors: "", authCors: "", jwtSecret: "fixture", cookieSecret: "fixture" } }, admin: { disable: true }, modules: {} };');
  const guardOutput = path.join(fixture, 'packages/api/src/lib/boot/instance-identity-guard.js');
  fs.mkdirSync(path.dirname(guardOutput), {recursive: true});
  fs.writeFileSync(guardOutput, ts.transpileModule(compiledSource, {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, esModuleInterop: true },
  }).outputText);
  fs.writeFileSync(path.join(fixture, 'instrumentation.js'), ts.transpileModule(instrumentation, {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, esModuleInterop: true },
  }).outputText);
  const configRoot = path.join(root, 'config');
  fs.mkdirSync(path.join(configRoot, 'gp-test'), { recursive: true });
  fs.writeFileSync(path.join(configRoot, 'gp-test', 'instance.yaml'), 'instance_id: foreign-instance\n');
  const env = {
    PATH: process.env.PATH, HOME: root, NODE_ENV: 'production',
    GP_INSTANCE_ID: 'gp-test', GP_CONFIG_ROOT: configRoot,
    MEDUSA_DISABLE_TELEMETRY: 'true', TS_NODE_TRANSPILE_ONLY: 'true',
    TS_NODE_COMPILER_OPTIONS: '{"module":"CommonJS","moduleResolution":"node","esModuleInterop":true}',
  };
  const cli = path.join(process.cwd(), 'node_modules/@medusajs/cli/cli.js');
  for (const item of [
    { name: 'guard-direct', args: ['-e', 'require("./packages/api/src/lib/boot/instance-identity-guard.js").enforceBootInstanceIdentity()'] },
    { name: 'medusa-start', args: [cli, 'start', '--port', '0'] },
  ]) {
    const run = cp.spawnSync(process.execPath, item.args, { cwd: fixture, env, encoding: 'utf8', timeout: 45000 });
    result.cases.push({ name: item.name, status: run.status, signal: run.signal,
      error: run.error ? run.error.code : null, stdout: run.stdout, stderr: run.stderr });
  }
  const refusedCorrectly = result.cases.every(item => item.status === 1 && item.signal === null && item.error === null && item.stderr.includes('BOOT_INSTANCE_IDENTITY_MISMATCH'));
  fs.writeFileSync(path.join(configRoot, 'gp-test', 'instance.yaml'), 'instance_id: gp-test\n');
  const positive = cp.spawnSync(process.execPath, ['-e', 'require("./instrumentation.js").register()'],
    {cwd: fixture, env, encoding: 'utf8', timeout: 45000});
  result.cases.push({name: 'instrumentation-positive', status: positive.status, signal: positive.signal,
    error: positive.error ? positive.error.code : null, stdout: positive.stdout, stderr: positive.stderr});
  result.passed = refusedCorrectly && positive.status === 0 && positive.signal === null && !positive.error
    && !positive.stderr.includes('REFUSED');
  const target = path.join(__dirname, mutant ? 'result-mutant.json' : 'result.json');
  fs.writeFileSync(target, JSON.stringify(result, null, 2) + '\n');
  console.log(JSON.stringify(result, null, 2));
  if (!result.passed) process.exitCode = 1;
} finally {
  fs.rmSync(root, { recursive: true, force: true });
}
