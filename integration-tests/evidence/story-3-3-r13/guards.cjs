// Narzędzia pomiarowe ADR-280; nie są ładowane przez produkt.
const fs=require('node:fs'), path=require('node:path'), {createHash}=require('node:crypto')
const coreRoot=fs.realpathSync(path.resolve(path.dirname(require.resolve('@medusajs/medusa/package.json')),'../core-flows'))
function verifyCoreDefaults(pinsFile=path.join(__dirname,'core-defaults-sha256.json')) {
  const pins=JSON.parse(fs.readFileSync(pinsFile,'utf8'))
  const version=JSON.parse(fs.readFileSync(path.join(coreRoot,'package.json'),'utf8')).version
  const mismatches=Object.entries(pins.files).filter(([file,hash]) =>
    createHash('sha256').update(fs.readFileSync(path.join(coreRoot,file))).digest('hex')!==hash).map(([file])=>file)
  if (version!==pins.version) mismatches.push('version')
  const {bootPhaseTables}=require('../../manual/story-3-3-r9-s1b.cjs')
  const listHash=createHash('sha256').update(JSON.stringify(bootPhaseTables())).digest('hex')
  if(pins.boot_phase_tables_sha256!==listHash) mismatches.push('boot_phase_tables')
  if(pins.schema!=='gp.s1b.core-defaults-sha256/1' || Object.keys(pins.files).length!==6) mismatches.push('pin_manifest')
  return {status:mismatches.length?'FAIL':'PASS',version,mismatches}
}
async function catalogGuard(client,tables,runId) {
  const names=[...tables.createDefaults,...tables.F3].sort()
  const rows=(await client.query(`SELECT c.relname,c.relrowsecurity,c.relforcerowsecurity,
    EXISTS (SELECT 1 FROM pg_attribute a WHERE a.attrelid=c.oid AND a.attnum>0
      AND NOT a.attisdropped AND a.attname=ANY($2::text[])) AS has_market_column
    FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace
    WHERE n.nspname='public' AND c.relname=ANY($1::text[]) ORDER BY c.relname`,
    [names,['market_id','gp_market_id']])).rows
  const complete=JSON.stringify(rows.map(r=>r.relname))===JSON.stringify(names)
  return {schema:'gp.s1b.boot-tables-guard/1',capture_run_id:runId,
    status:complete&&!rows.some(r=>r.relrowsecurity||r.relforcerowsecurity||r.has_market_column)?'PASS':'FAIL',rows}
}
module.exports={coreRoot,verifyCoreDefaults,catalogGuard}
