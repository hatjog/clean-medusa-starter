/** S-1b: reprodukowalna sonda źródeł zainstalowanego rdzenia, bez stacka.
 * Nie jest pomiarem SQL, tabel linków ani dostarczenia zdarzenia pierwszego bootu.
 * node integration-tests/manual/story-3-3-r6-s1b-code-probe.cjs <output.json>
 */
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const assert = require('node:assert/strict');
const { createRequire } = require('node:module');
const nativeRequire = createRequire(require.resolve('@medusajs/framework/utils'));
const roots = {
  '@medusajs/medusa': path.dirname(require.resolve('@medusajs/medusa/package.json')),
  '@medusajs/test-utils': path.dirname(require.resolve('@medusajs/test-utils/package.json')),
  '@medusajs/utils': path.resolve(path.dirname(nativeRequire.resolve('@medusajs/utils')), '..'),
  '@medusajs/core-flows': path.resolve(path.dirname(require.resolve('@medusajs/core-flows')), '..'),
};
const sources = {};
function read(pkg, relative) {
  const file = path.join(roots[pkg], relative);
  const text = fs.readFileSync(file, 'utf8');
  sources[`${pkg}/${relative}`] = { sha256: crypto.createHash('sha256').update(text).digest('hex') };
  return text;
}
const loader = read('@medusajs/medusa', 'dist/loaders/index.js');
const phases = ['new framework_1.MedusaAppLoader().load()', 'await workflowLoader.load()',
  'await subscribersLoader(plugins, container)', 'await jobsLoader(plugins, container)',
  'await loadEntrypoints(plugins, container, expressApp, rootDirectory)',
  'await createDefaultsWorkflow(container).run()', 'await onApplicationStart()'];
let previous = -1;
const order = phases.map(call => {
  const offset = loader.indexOf(call);
  assert(offset > previous, `native loader order changed: ${call}`);
  previous = offset;
  return { call, line: loader.slice(0, offset).split('\n').length };
});
const runner = read('@medusajs/test-utils', 'dist/medusa-test-runner.js');
const beforeEach = runner.slice(runner.indexOf('async beforeEach()'), runner.indexOf('async afterEach()'));
assert(beforeEach.includes('await medusaAppLoader.runModulesLoader()'));
assert(beforeEach.includes('await (0, core_flows_1.createDefaultsWorkflow)(copiedContainer).run()'));
assert(!beforeEach.includes('loaders_1.default'));
const config = read('@medusajs/utils', 'dist/common/define-config.js');
assert(config.includes('MODULE_PACKAGE_NAMES[modules_sdk_1.Modules.WORKFLOW_ENGINE]'));
assert(config.includes('TEMPORARY_REDIS_MODULE_PACKAGE_NAMES[modules_sdk_1.Modules.WORKFLOW_ENGINE]'));
const { MODULE_PACKAGE_NAMES, TEMPORARY_REDIS_MODULE_PACKAGE_NAMES, Modules } = require('@medusajs/framework/utils');
assert.equal(MODULE_PACKAGE_NAMES[Modules.WORKFLOW_ENGINE], '@medusajs/medusa/workflow-engine-inmemory');
assert.equal(TEMPORARY_REDIS_MODULE_PACKAGE_NAMES[Modules.WORKFLOW_ENGINE], '@medusajs/medusa/workflow-engine-redis');
const defaults = read('@medusajs/core-flows', 'dist/defaults/workflows/create-defaults.js');
assert(defaults.includes('linkSalesChannelsToApiKeyWorkflow.runAsStep'));
const commands = {};
for (const mode of ['start', 'develop', 'exec']) {
  const text = read('@medusajs/medusa', `dist/commands/${mode}.js`);
  commands[mode] = { uses_loaders_module: text.includes('require("../loaders")') };
  assert(commands[mode].uses_loaders_module);
}
const output = {
  schema: 'gp.adr276.s1b-code-probe/1', status: 'NEEDS-LIVE-RUN',
  measurement: 'installed_source_characterization_only', sources, order, commands,
  worker_modes: {
    shared: { subscribers: true, jobs: true, routes: true },
    server: { subscribers: true, jobs: false, routes: true },
    worker: { subscribers: true, jobs: true, routes: false },
  },
  integration_runner: { first_case: 'setupApplication -> startApp', subsequent_case: 'runModulesLoader -> createDefaults; bypasses loaders/index',
    measured_cases: 0, requires_test_utils_patch: true },
  unmeasured: ['knex query phase/stack/target tables before F4 in every mode',
    'first boot sales_channel/api_key link tables', 'first boot event delivery',
    'two cases of one native integration runner session', 'all acquire dispositions after F4'],
  conclusion: 'P2 filter can be tested independently; F2 wiring and runtime pool activation require the remaining ADR-276 boot/runner work. No claim of full S-1b PASS.',
};
const out = process.argv[2];
assert(out, 'output path required');
fs.mkdirSync(path.dirname(out), { recursive: true });
fs.writeFileSync(out, JSON.stringify(output, null, 2) + '\n');
console.log('S-1b code probe: source assertions PASS; runtime measurement NEEDS-LIVE-RUN');
