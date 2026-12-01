// Provisioning naprawczy pg_profile; nie uruchamia stacka ani serwera.
const fs = require('node:fs')
const path = require('node:path')
const crypto = require('node:crypto')
const { Client } = require('pg')
const quote = value => '"' + value.replaceAll('"', '""') + '"'

async function sellerPlan() {
  const root = path.join(path.dirname(require.resolve('@mercurjs/core/package.json')), '.medusa/server/src/modules/seller/migrations')
  const statements = [], sources = []
  for (const file of fs.readdirSync(root).filter(name => name.endsWith('.js')).sort()) {
    const source = fs.readFileSync(path.join(root, file))
    sources.push({ file, sha256: crypto.createHash('sha256').update(source).digest('hex') })
    const Migration = Object.values(require(path.join(root, file))).find(value => typeof value === 'function')
    const migration = Object.create(Migration.prototype)
    migration.addSql = sql => statements.push(sql)
    await migration.up()
  }
  const create = statements.find(sql => /^create table if not exists "seller" /i.test(sql))
  if (!create) throw new Error('GP_PROFILE_SELLER_MIGRATION_REQUIRED')
  return { create, additions: statements.filter(sql => /^alter table if exists "seller" add column /i.test(sql)),
    indexes: statements.filter(sql => /^create (unique )?index .* ON "seller" /i.test(sql)),
    backfills: statements.filter(sql => /^update "seller" /i.test(sql)),
    obsolete_constraints: statements.filter(sql => /^alter table if exists "seller" drop constraint /i.test(sql)), sources }
}

async function refresh(connectionString, plan, apply) {
  const url = new URL(connectionString)
  if (url.pathname !== '/gp_mercur_pg_test' && !/^\/gp_story_seller_[a-f0-9]{16}_pg_test$/.test(url.pathname)) throw new Error('GP_PROFILE_TEMPLATE_REQUIRED')
  const client = new Client({ connectionString })
  const report = { database: url.pathname.slice(1), applied: false, sources: plan.sources }
  try {
    await client.connect(); await client.query('BEGIN')
    await client.query("SET LOCAL lock_timeout='5s'")
    await client.query("SELECT pg_advisory_xact_lock(hashtext('gp.pg_profile.seller-provision'))")
    const marker = (await client.query(`SELECT instance_id, stack_role, current_user AS login_role,
      (SELECT pg_get_userbyid(datdba) FROM pg_database WHERE datname=current_database()) AS owner
      FROM gp_meta.stack_marker WHERE singleton`)).rows[0]
    if (marker?.instance_id !== 'gp-test' || marker.stack_role !== 'pg_profile' || marker.owner !== marker.login_role) throw new Error('GP_PROFILE_MARKER_REFUSED')
    report.marker_before = marker
    await client.query('LOCK TABLE public.seller IN ACCESS EXCLUSIVE MODE')
    const columns = async table => (await client.query(`SELECT a.attname AS name, format_type(a.atttypid,a.atttypmod) AS type,
      a.attnotnull AS required, pg_get_expr(d.adbin,d.adrelid) AS default_sql
      FROM pg_attribute a LEFT JOIN pg_attrdef d ON d.adrelid=a.attrelid AND d.adnum=a.attnum
      WHERE a.attrelid=$1::regclass AND a.attnum>0 AND NOT a.attisdropped ORDER BY a.attnum`, [table])).rows
    report.before = await columns('public.seller')
    const stub = ['currency_code','email','handle','id','metadata','name']
    report.rows_before = (await client.query('SELECT count(*)::int AS count FROM public.seller')).rows[0].count
    await client.query(plan.create.replace('create table if not exists "seller"', 'create temporary table "gp_seller_canonical"'))
    for (const sql of [...plan.additions, ...plan.indexes]) await client.query(sql.replaceAll('"seller"', '"gp_seller_canonical"'))
    const canonical = await columns('pg_temp.gp_seller_canonical')
    const names = report.before.map(c => c.name).sort().join(',')
    if (names !== stub.join(',') && names !== canonical.map(c => c.name).sort().join(',')) throw new Error('GP_PROFILE_SELLER_NOT_EXACT_LEGACY_STUB')
    const constraints = async table => (await client.query('SELECT conname AS name, contype AS type, pg_get_constraintdef(oid) AS definition FROM pg_constraint WHERE conrelid=$1::regclass ORDER BY conname', [table])).rows
    const canonicalConstraints = await constraints('pg_temp.gp_seller_canonical')
    const actualConstraints = await constraints('public.seller')
    if (!actualConstraints.some(c => c.type === 'p' && c.definition === 'PRIMARY KEY (id)')) throw new Error('GP_PROFILE_SELLER_PRIMARY_KEY_REFUSED')
    for (const column of canonical) {
      const current = report.before.find(c => c.name === column.name)
      if (current && current.type !== column.type) throw new Error('GP_PROFILE_SELLER_TYPE_REFUSED')
      if (current && current.default_sql !== column.default_sql) throw new Error('GP_PROFILE_SELLER_DEFAULT_REFUSED')
      if (!current) await client.query(`ALTER TABLE public.seller ADD COLUMN ${quote(column.name)} ${column.type}${column.default_sql ? ' DEFAULT '+column.default_sql : ''}${column.required ? ' NOT NULL' : ''}`)
      else if (column.required && !current.required) {
        if ((await client.query(`SELECT 1 FROM public.seller WHERE ${quote(column.name)} IS NULL LIMIT 1`)).rows.length) throw new Error('GP_PROFILE_REQUIRED_VALUE_MISSING')
        await client.query(`ALTER TABLE public.seller ALTER COLUMN ${quote(column.name)} SET NOT NULL`)
      }
    }
    for (const constraint of canonicalConstraints.filter(c => c.type === 'c')) {
      const name = constraint.name.replace('gp_seller_canonical', 'seller')
      const current = actualConstraints.find(c => c.name === name)
      if (current && current.definition !== constraint.definition) throw new Error('GP_PROFILE_SELLER_CHECK_REFUSED')
      if (!current) await client.query(`ALTER TABLE public.seller ADD CONSTRAINT ${quote(name)} ${constraint.definition}`)
    }
    for (const sql of [...plan.backfills, ...plan.indexes]) await client.query(sql)
    const indexes = async table => (await client.query('SELECT c.relname AS name, pg_get_indexdef(i.indexrelid) AS definition FROM pg_index i JOIN pg_class c ON c.oid=i.indexrelid WHERE i.indrelid=$1::regclass ORDER BY c.relname', [table])).rows
    const actualIndexes = await indexes('public.seller')
    const canonicalIndexes = await indexes('pg_temp.gp_seller_canonical')
    for (const expected of canonicalIndexes) {
      const definition = expected.definition.replace(/ON pg_temp(?:_\d+)?\.gp_seller_canonical /, 'ON public.seller ')
      if (!actualIndexes.some(i => i.name === expected.name && i.definition === definition)) throw new Error('GP_PROFILE_SELLER_INDEX_REFUSED')
    }
    report.constraints_after = await constraints('public.seller')
    report.indexes_after = actualIndexes
    report.obsolete_constraints_not_reintroduced = plan.obsolete_constraints
    report.after = await columns('public.seller')
    report.rows_after = (await client.query('SELECT count(*)::int AS count FROM public.seller')).rows[0].count
    report.marker_after = (await client.query('SELECT instance_id, stack_role FROM gp_meta.stack_marker WHERE singleton')).rows[0]
    await client.query('DROP TABLE pg_temp.gp_seller_canonical')
    await client.query(apply ? 'COMMIT' : 'ROLLBACK')
    report.applied = apply
    return report
  } catch (error) { await client.query('ROLLBACK').catch(() => {}); throw error }
  finally { await client.end() }
}
module.exports = { sellerPlan, refresh }
if (require.main === module) {
  const url = new URL(process.env.GP_MERCUR_DATABASE_URL); url.pathname = '/gp_mercur_pg_test'
  sellerPlan().then(plan => refresh(url.href, plan, process.argv.includes('--apply')))
    .then(report => process.stdout.write(JSON.stringify(report, null, 2)+'\n'))
    .catch(error => { console.error('GP_PROFILE_REFRESH_REFUSED: '+(String(error.message).startsWith('GP_') ? error.message : error.code || error.name)); process.exitCode = 1 })
}
