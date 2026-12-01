const fs=require('node:fs'),path=require('node:path'),{randomUUID}=require('node:crypto')
const {clone,cleanup,connected}=require('./owned.cjs'),{template,catalogGuard}=require('./guards.cjs')
async function main() {
 const out=process.env.GP_R12_EVIDENCE,d=await clone(out),entries=template().boot_phase_tables
 try {await connected(d.names[0],async c=>{
  const capture={capture_run_id:randomUUID(),queries:[]}
  const save=async(name)=>{const doc=await catalogGuard(c,entries,capture);fs.writeFileSync(path.join(out,name+'.json'),JSON.stringify(doc,null,2)+'\n');return doc}
  if((await save('before')).status!=='PASS') throw Error('baseline_not_green')
  for(const [name,sql] of [['tax-rls','ALTER TABLE tax_provider ENABLE ROW LEVEL SECURITY'],['price-market','ALTER TABLE price_preference ADD COLUMN market_id text']]) {
   await c.query('BEGIN')
   try {await c.query(sql);if((await save(name)).status!=='FAIL') throw Error('mutant_not_red')}
   finally {await c.query('ROLLBACK')}
  }
  if((await save('after')).status!=='PASS') throw Error('rollback_not_green')
 })} finally {await cleanup(out)}
}
main().catch(e=>{console.log(JSON.stringify({code:e.code||e.name}));process.exitCode=1})
