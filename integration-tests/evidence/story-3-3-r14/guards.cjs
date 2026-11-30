const fs=require('node:fs'),path=require('node:path')
const fragment=path.resolve(__dirname,'../../../../../_bmad-output/releases/v1.17.0/implementation-artifacts/evidence/populacje/sm-1-powierzchnie.d/admin-core.json')
function template() {return JSON.parse(fs.readFileSync(fragment,'utf8')).surfaces.find(r=>r.name==='admin-core:module-loaders').template}
async function catalogGuard(client,entries,capture) {
  const observed=(capture.queries||[]).filter(q=>!q.armed&&q.pool?.source!=='module_dedicated_pool').flatMap(q=>q.tables||[])
  const names=[...new Set([...entries.map(e=>e.table),...observed.map(t=>t.replace(/^public\./,''))])].sort()
  const rows=(await client.query(`SELECT c.relname,c.relrowsecurity,c.relforcerowsecurity,
    EXISTS (SELECT 1 FROM pg_attribute a WHERE a.attrelid=c.oid AND a.attnum>0
      AND NOT a.attisdropped AND a.attname=ANY($2::text[])) AS has_market_column
    FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace
    WHERE n.nspname='public' AND c.relname=ANY($1::text[]) ORDER BY c.relname`,
    [names,['market_id','gp_market_id']])).rows
  const complete=JSON.stringify(rows.map(r=>r.relname))===JSON.stringify(names)
  return {schema:'gp.s1b.boot-tables-guard/1',capture_run_id:capture.capture_run_id,
    checked_tables:names,status:complete&&!rows.some(r=>r.relrowsecurity||r.relforcerowsecurity||r.has_market_column)?'PASS':'FAIL',rows}
}
module.exports={catalogGuard,template,fragment}
