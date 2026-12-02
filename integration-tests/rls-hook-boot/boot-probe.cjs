/**
 * Story 3.7: nowy proces, rzeczywisty default loader Medusy i MedusaAppLoader.
 * Test nie prowadzi callbacków F2–F5. Mutacje powstają w kopiach tymczasowych;
 * nigdy nie zapisują do node_modules współdzielonego z głównym checkoutem.
 */
const fs = require('node:fs')
const path = require('node:path')
const Module = require('node:module')
const { randomUUID } = require('node:crypto')
const args = process.argv.slice(2)
const opt = (key) => args[args.indexOf(key) + 1]
const mode = args.includes('--mode') ? opt('--mode') : 'start'
const scenario = args.includes('--scenario') ? opt('--scenario') : 'boot'
const out = args.includes('--out') ? opt('--out') : opt('--json-out')
const runId = args.includes('--run-id') ? opt('--run-id') : randomUUID()
const report = { schema: 'gp.rls-hook-boot.runtime/2', run_id: runId, mode,
  verdict: 'NOT_MEASURED', installed: false, loader_completed: false, before_http: false,
  voucher_module_loaded: false,
  pg: null, database: null, error_code: null, admin: null, job: null }
const backend = path.resolve(__dirname, '../..')
const fixture = path.join(__dirname, 'app')
let runtime, adminDb, db, schema, actorId
let saved = false
function save() { if (out) fs.writeFileSync(out, JSON.stringify(report, null, 2) + '\n'); saved = true }
// MedusaAppLoader terminates the process on a rejected module loader. Its
// refusal is an observed FAIL as well; persist it even before main().catch.
process.on('exit', (code) => {
  if (!saved) {
    report.verdict = report.database && code !== 0 ? 'FAIL' : 'NOT_MEASURED'
    report.error_code = 'GP_BOOT_MODULE_LOADER_REFUSED'
    save()
  }
})
async function main() {
  // Probe ma własną, jawną granicę DB, również poza Jest/globalSetup.
  const { assertAllDatabaseUrlsAreTest, readStackMarker, evaluateStackMarker } = require('../test-db-guard')
  assertAllDatabaseUrlsAreTest(process.env, 'story-3-7-boot-probe')
  const target = new URL(process.env.DATABASE_URL)
  const database = target.pathname.slice(1)
  if (!['gp_mercur_pg_test', 'gp_core_pg_test'].includes(database) || target.hostname !== '127.0.0.1' || target.port !== '55432') {
    throw Object.assign(new Error(), { code: 'GP_BOOT_PROBE_TARGET_REFUSED' })
  }
  report.database = database
  const knex = require('knex')
  adminDb = knex({ client: 'pg', connection: process.env.DATABASE_URL, pool: { min: 0, max: 2 } })
  const marker = await readStackMarker({ query: (sql, values) => adminDb.raw(sql, values) })
  const allowed = evaluateStackMarker('pg_profile', marker)
  if (!allowed.allowed) throw Object.assign(new Error(), { code: allowed.code })
  process.env.GP_INSTANCE_ID = 'gp-test'
  process.env.NODE_ENV = 'test'
  // Rzeczywisty config weryfikuje tożsamość dedykowanych ról ADR-276.
  // Sekrety pochodzą z env gp-test; oba połączenia trafiają do celu profilu.
  for (const [variable, role, secret] of [
    ['GP_AUTH_IDENTITY_DATABASE_URL', 'gp_auth_identity', 'GP_AUTH_IDENTITY_DATABASE_PASSWORD'],
    ['GP_WORKFLOW_ENGINE_DATABASE_URL', 'gp_workflow_engine', 'GP_WORKFLOW_ENGINE_DATABASE_PASSWORD'],
  ]) {
    if (!process.env[secret]) throw Object.assign(new Error(), { code: 'GP_BOOT_POOL_SECRET_REQUIRED' })
    const url = new URL(process.env.DATABASE_URL)
    url.username = role; url.password = process.env[secret]
    process.env[variable] = url.href
  }
  delete process.env.GP_RLS_HOOK_RUNTIME_REGISTRY_OUT
  if (Object.hasOwn(process.env, 'GP_RLS_HOOK_OBSERVATION_MODE')) throw Object.assign(new Error(), { code: 'GP_BOOT_OBSERVATION_ENV_REFUSED' })
  process.env.MEDUSA_WORKER_MODE = mode === 'worker' ? 'worker' : 'server'
  const swc = require('@swc/core')
  Module._extensions['.ts'] = (module, filename) => {
    const source = fs.readFileSync(filename, 'utf8')
    const result = swc.transformSync(source, { filename, jsc: { parser: { syntax: 'typescript', decorators: true },
      target: 'es2022', transform: { legacyDecorator: true, decoratorMetadata: true } }, module: { type: 'commonjs' } })
    module._compile(result.code, filename)
  }
  const originalJs = Module._extensions['.js']
  Module._extensions['.js'] = (module, filename) => {
    if (filename.replaceAll('\\', '/').endsWith('/@medusajs/medusa/dist/loaders/index.js')) {
      const source = fs.readFileSync(process.env.GP_BOOT_PROBE_LOADER_SOURCE || filename, 'utf8')
      const checkpoint = 'if (!isWorkerMode(configModule)) expressApp.use(gp.httpGuard(container));'
      if (!source.includes(checkpoint)) throw Object.assign(new Error(), { code: 'GP_BOOT_CHECKPOINT_MISSING' })
      module._compile(source.replace(checkpoint, 'global.__gpStory37BeforeDispatch(container);\n    ' + checkpoint), filename)
    } else originalJs(module, filename)
  }
  process.argv = ['node', '/fixture/medusa', mode === 'worker' ? 'start' : mode]
  process.env.TEST_TYPE = mode === 'medusaIntegrationTestRunner' ? 'integration:modules' : 'story-3-7-boot-probe'
  // Bazy profili wymagają tego samego nośnika grantów dedykowanych pul,
  // który w aplikacji poprzedza boot. Nie zastępujemy macierzy własnym GRANT.
  const { MODULE_POOL_ROLES_UP_SQL } = require(path.join(backend,
    'packages/api/src/migrations/Migration20261130120000ModuleDedicatedPoolRoles.ts'))
  await adminDb.raw(MODULE_POOL_ROLES_UP_SQL)
  report.prerequisites = ['Migration20261130120000ModuleDedicatedPoolRoles']
  // Fresh core profile databases have native tables but not the grants from
  // infra/postgres/migrations/003-rls-market-isolation.sql. Reuse the narrow
  // existing GP carrier for the single fixed pre-context F4 map read.
  const { VOUCHER_PII_REDACTION_COLUMN_GRANTS } = require(path.join(backend,
    'packages/api/src/migrations/Migration20261115160000VoucherPiiCompanionTablesRls.ts'))
  const mapReadGrant = VOUCHER_PII_REDACTION_COLUMN_GRANTS.find(entry => entry.table === 'sales_channel')
  await adminDb.raw(mapReadGrant.sql + ' TO medusa_store')
  report.prerequisites.push('Migration20261115160000VoucherPiiCompanionTablesRls:sales_channel-column-grant')
  if (scenario === 'first-admin-job') {
    // App migrations are separate from Medusa module migrations. Apply the
    // existing carrier, never a hand-written replacement of its grant table.
    const { Migration20260507400000AdminCapabilityGrantsTable: GrantMigration } = require(path.join(backend,
      'packages/api/src/migrations/Migration20260507400000AdminCapabilityGrantsTable.ts'))
    const statements = []
    const migration = Object.create(GrantMigration.prototype)
    migration.addSql = (sql) => statements.push(sql)
    await migration.up()
    for (const sql of statements) await adminDb.raw(sql)
    await adminDb.raw('GRANT SELECT (actor_id, capability, revoked_at) ON admin_capability_grants TO medusa_store')
    report.prerequisites.push('Migration20260507400000AdminCapabilityGrantsTable', 'fixture:admin-fixed-read-column-grant')
  }
  // Integrity verification is still enforced for the unmodified baseline. The
  // f4 mutant is transformed on require, after files have been verified.
  global.__gpStory37BeforeDispatch = (container) => {
    const { ContainerRegistrationKeys: Keys } = require('@medusajs/framework/utils')
    const hook = require(path.join(backend, 'packages/api/src/lib/rls-pool-hook.ts'))
    report.before_http = hook.isRlsPoolHookInstalled(container.resolve(Keys.PG_CONNECTION))
    report.checkpoint = 'medusa-loader:before-http-guard-and-jobs'
  }
  const loader = require(path.join(path.dirname(require.resolve('@medusajs/medusa/package.json')), 'dist/loaders/index.js'))
  const express = require('express')
  const app = express()
  runtime = await loader.default({ directory: fixture, expressApp: app, skipLoadingEntryPoints: true })
  report.loader_completed = true
  report.voucher_module_loaded = !!runtime.container.resolve('voucher', { allowUnregistered: true })
  if (!report.voucher_module_loaded) throw Object.assign(new Error(), { code: 'GP_BOOT_VOUCHER_MODULE_NOT_LOADED' })
  const { ContainerRegistrationKeys: Keys } = require('@medusajs/framework/utils')
  db = runtime.container.resolve(Keys.PG_CONNECTION)
  const rls = require(path.join(backend, 'packages/api/src/lib/rls-pool-hook.ts'))
  report.installed = rls.isRlsPoolHookInstalled(db)
  const installing = ['start','develop','exec','worker','medusaIntegrationTestRunner'].includes(mode)
  if (installing && scenario === 'first-admin-job') {
    await firstAdminJob(app, runtime.container)
  } else if (installing) {
    const { marketContextStorage } = require(path.join(backend, 'packages/api/src/lib/market-context.ts'))
    const status = await marketContextStorage.run({ market_id: 'bonbeauty', instance_id: 'gp-test' }, async () => await db.raw("SELECT current_user, current_setting('app.gp_market_id') AS market_id"))
    report.pg = status.rows[0]
    schema = 'story37_' + randomUUID().replaceAll('-', '')
    await adminDb.raw(`CREATE SCHEMA ${schema}`)
    await adminDb.raw(`CREATE TABLE ${schema}.resources (id text PRIMARY KEY, market_id text NOT NULL)`)
    await adminDb.raw(`INSERT INTO ${schema}.resources VALUES ('own-a', 'bonbeauty'), ('foreign-b', 'testmarketb')`)
    await adminDb.raw(`ALTER TABLE ${schema}.resources ENABLE ROW LEVEL SECURITY`)
    await adminDb.raw(`ALTER TABLE ${schema}.resources FORCE ROW LEVEL SECURITY`)
    await adminDb.raw(`CREATE POLICY market_isolation ON ${schema}.resources TO medusa_store USING (market_id = current_setting('app.gp_market_id', true))`)
    await adminDb.raw(`GRANT USAGE ON SCHEMA ${schema} TO medusa_store`)
    await adminDb.raw(`GRANT SELECT ON ${schema}.resources TO medusa_store`)
    const read = (market, foreign = false) => marketContextStorage.run({ market_id: market, instance_id: 'gp-test' }, async () =>
      (await db.raw(`SELECT id, market_id FROM ${schema}.resources ${foreign ? "WHERE id = 'foreign-b'" : ''} ORDER BY id`)).rows)
    report.isolation = { bonbeauty: await read('bonbeauty'), testmarketb: await read('testmarketb'),
      foreign_in_bonbeauty: await read('bonbeauty', true), without_rls: (await adminDb.raw(`SELECT id, market_id FROM ${schema}.resources ORDER BY id`)).rows }
    let denied = false
    try { await db.raw('SELECT 1') } catch (error) { denied = String(error.message).includes('missing_market_context') }
    report.contextless_acquire_denied = denied
    if (!report.installed || report.pg.current_user !== 'medusa_store' || report.pg.market_id !== 'bonbeauty' || !denied) {
      throw Object.assign(new Error(), { code: 'GP_BOOT_RUNTIME_HOOK_NOT_ENFORCING' })
    }
  } else {
    const status = await db.raw('SELECT current_user')
    report.pg = { ...status.rows[0], market_id: null }
    if (report.installed) throw Object.assign(new Error(), { code: 'GP_BOOT_MAINTENANCE_HOOK_INSTALLED' })
  }
  report.verdict = 'PASS'
}
async function firstAdminJob(app, container) {
  if (process.env.GP_ADMIN_CORE_MARKET_CONTEXT_ENABLED !== '1') {
    throw Object.assign(new Error(), { code: 'GP_BOOT_ADMIN_ROLLOUT_NOT_ENABLED' })
  }
  const { asValue } = require('@medusajs/framework/awilix')
  const { createAdminCoreMarketMiddleware } = require(path.join(backend, 'packages/api/src/api/middlewares/admin-core.ts'))
  const { runPerRosterMarket } = require(path.join(backend, 'packages/api/src/lib/system-market-roster.ts'))
  schema = 'story37_' + randomUUID().replaceAll('-', '')
  actorId = schema
  await adminDb.raw(`CREATE SCHEMA ${schema}`)
  await adminDb.raw(`CREATE TABLE ${schema}.resources (id text PRIMARY KEY, market_id text NOT NULL)`)
  await adminDb.raw(`INSERT INTO ${schema}.resources VALUES ('own-a', 'bonbeauty'), ('foreign-b', 'testmarketb')`)
  await adminDb.raw(`ALTER TABLE ${schema}.resources ENABLE ROW LEVEL SECURITY`)
  await adminDb.raw(`ALTER TABLE ${schema}.resources FORCE ROW LEVEL SECURITY`)
  await adminDb.raw(`CREATE POLICY market_isolation ON ${schema}.resources TO medusa_store USING (market_id = current_setting('app.gp_market_id', true))`)
  await adminDb.raw(`GRANT USAGE ON SCHEMA ${schema} TO medusa_store`)
  await adminDb.raw(`GRANT SELECT ON ${schema}.resources TO medusa_store`)
  await adminDb('admin_capability_grants').insert({ actor_id: actorId, capability: '__super_admin__', granted_by: 'story-3-7-pg' })
  container.register({ gp_market_loader: asValue({ listActive: async () => ['bonbeauty', 'testmarketb'] }) })
  const query = async (id) => {
    const status = (await db.raw("SELECT current_user, current_setting('app.gp_market_id') AS market_id")).rows[0]
    const rows = id ? (await db.raw(`SELECT id, market_id FROM ${schema}.resources WHERE id = ? ORDER BY id`, [id])).rows :
      (await db.raw(`SELECT id, market_id FROM ${schema}.resources ORDER BY id`)).rows
    return { ...status, rows }
  }
  // Jest does not fake requests: Express receives an actual HTTP request. The
  // fixture supplies only authentication identity; GP's real middleware reads
  // its assignment through the armed pool and scopes next() with the header.
  app.use((req, _res, next) => { req.scope = container.createScope(); req.auth_context = { actor_id: actorId, actor_type: 'user' }; next() })
  app.use('/admin/*', createAdminCoreMarketMiddleware())
  app.get('/admin/boot-proof', async (req, res, next) => { try { res.json(await query(req.query.id)) } catch (error) { next(error) } })
  app.use((error, _req, res, _next) => res.status(500).json({ code: error.code || 'GP_BOOT_ADMIN_QUERY_FAILED' }))
  const server = app.listen(0, '127.0.0.1')
  await new Promise(resolve => server.once('listening', resolve))
  const base = `http://127.0.0.1:${server.address().port}`
  try {
    const request = async (market, id) => {
      const response = await fetch(base + '/admin/boot-proof' + (id ? '?id=' + id : ''), { headers: market ? { 'x-gp-market-id': market } : {} })
      return { status: response.status, body: await response.json() }
    }
    const first = await request('bonbeauty')
    report.admin = { first, foreign: await request('bonbeauty', 'foreign-b'), other_market: await request('testmarketb'), missing_header: await request(null) }
    report.pg = { current_user: first.body.current_user, market_id: first.body.market_id }
    report.job = await runPerRosterMarket(container, { surface: 'job', name: 'story-3-7-first-job' }, console, async () => query())
    // Positive control proves foreign rows really exist when isolation is absent.
    report.unscoped_control = (await adminDb.raw(`SELECT id, market_id FROM ${schema}.resources ORDER BY id`)).rows
    let denied = false
    try { await db.raw('SELECT 1') } catch (error) { denied = String(error.message).includes('missing_market_context') }
    report.contextless_acquire_denied = denied
    if (first.status !== 200 || first.body.current_user !== 'medusa_store' || first.body.market_id !== 'bonbeauty' ||
      first.body.rows.length !== 1 || first.body.rows[0].id !== 'own-a' || report.admin.foreign.body.rows.length !== 0 ||
      report.admin.other_market.body.rows[0].id !== 'foreign-b' || report.admin.missing_header.status !== 400 ||
      report.job.length !== 2 || report.job.some(row => row.status !== 'ok' || row.value.current_user !== 'medusa_store' || row.value.market_id !== row.market_id || row.value.rows.length !== 1 || row.value.rows[0].market_id !== row.market_id) ||
      report.unscoped_control.length !== 2 || !denied) throw Object.assign(new Error(), { code: 'GP_BOOT_FIRST_ADMIN_JOB_ISOLATION_FAILED' })
  } finally { await new Promise(resolve => server.close(resolve)) }
}
main().catch((error) => {
  report.verdict = report.database && !['ECONNREFUSED','ENOTFOUND','ETIMEDOUT'].includes(error.code) ? 'FAIL' : 'NOT_MEASURED'
  report.error_code = error.code || (/GP_[A-Z0-9_]+/.exec(String(error.message)) || [])[0] || 'GP_BOOT_PROBE_FAILED'
  const missingRelation = /relation "([A-Za-z0-9_.-]+)" does not exist/.exec(String(error.message))
  if (missingRelation) report.error_relation = missingRelation[1]
  if (process.env.GP_BOOT_PROBE_DEBUG === '1') console.error(error)
}).finally(async () => {
  try { require(path.join(backend, 'packages/api/src/loaders/market-context-cache.ts')).marketContextCache.destroy() } catch {}
  try { if (runtime) await runtime.shutdown() } catch {}
  try { if (schema) await adminDb.raw(`DROP SCHEMA IF EXISTS ${schema} CASCADE`); if (actorId) await adminDb('admin_capability_grants').where({ actor_id: actorId }).delete(); if (adminDb) await adminDb.destroy() } catch {}
  save()
  process.exit(report.verdict === 'PASS' ? 0 : report.verdict === 'NOT_MEASURED' ? 2 : 1)
})
