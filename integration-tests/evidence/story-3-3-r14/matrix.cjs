const fs=require('node:fs'),path=require('node:path'),Redis=require('ioredis')
const {clone,cleanup,connected}=require('./owned.cjs'),{measure}=require('./measure.cjs')
async function main() {
 const out=process.env.GP_R12_EVIDENCE
 if(!out||process.env.GP_R12_REDIS_URL!=='redis://127.0.0.1:16390/0') throw Error('owned_redis_required')
 const redis=new Redis(process.env.GP_R12_REDIS_URL)
 const summaryFile=path.join(out,'live-summary.json')
 const results=fs.existsSync(summaryFile)?JSON.parse(fs.readFileSync(summaryFile)):{schema:'gp.story33.r14.matrix/1',rows:{}}
 fs.mkdirSync(out,{recursive:true})
 const save=()=>fs.writeFileSync(path.join(out,'live-summary.json'),JSON.stringify(results,null,2)+'\n')
 try {
  for(const row of (process.env.GP_R14_ROW||'a,b,c,d,e,f-develop,f-exec').split(',')) {
   if(results.rows[row]) throw Error('row_already_measured_use_new_evidence_directory')
   await redis.flushdb()
   const size=await redis.dbsize();if(size!==0) throw Error('redis_not_empty')
   const dir=path.join(out,row),d=await clone(dir),session=path.join(dir,'clone.json')
   const entry={redis_initial_dbsize:size,databases:d.names,runs:{}}
   results.rows[row]=entry;save()
   const run=async(name,options)=>{entry.runs[name]=await measure(path.join(dir,name),session,options);save();return entry.runs[name]}
   try {
    if(row==='a') await run('shared',{GP_R12_WORKER_MODE:'shared',GP_S1B_DELIVERY_PROBE:''})
    if(row==='b') await run('shared',{GP_R12_WORKER_MODE:'shared',GP_S1B_DELIVERY_PROBE:'store.store.created'})
    if(row==='c') {
     await run('server',{GP_R12_WORKER_MODE:'server',GP_S1B_DELIVERY_PROBE:'store.store.created'})
     await run('worker',{GP_R12_WORKER_MODE:'worker',GP_R12_EXPECT_SEEDED:'1',GP_S1B_DELIVERY_PROBE:'store.store.created'})
    }
    if(row==='d') {
     const {prepareMutant}=require('./order-mutant.cjs')
     const mutant=prepareMutant();entry.mutant=mutant.evidence;save()
     try {await run('order-mutant',{GP_R12_WORKER_MODE:'shared',GP_S1B_DELIVERY_PROBE:'store.store.created',GP_S1B_ALLOW_ZERO_PROBE:'1',NODE_OPTIONS:'--require='+mutant.preload})}
     finally {fs.rmSync(mutant.root,{recursive:true,force:true})}
    }
    if(row==='e') {
     await run('first',{GP_R12_WORKER_MODE:'server',GP_S1B_DELIVERY_PROBE:''})
     await run('second',{GP_R12_WORKER_MODE:'server',GP_R12_EXPECT_SEEDED:'1',GP_S1B_DELIVERY_PROBE:''})
     await connected(d.names[0],c=>c.query("DELETE FROM tax_provider WHERE id='tp_system'"))
     await run('tax-drift',{GP_R12_WORKER_MODE:'server',GP_R12_EXPECT_SEEDED:'1',GP_S1B_DELIVERY_PROBE:''})
     await connected(d.names[0],c=>c.query('DELETE FROM store_currency; DELETE FROM store'))
     await run('partial',{GP_R12_WORKER_MODE:'server',GP_R12_EXPECT_SEEDED:'1',GP_S1B_DELIVERY_PROBE:''})
    }
    if(row.startsWith('f-')) await run(row,{GP_R12_MODE:row.slice(2),GP_R12_WORKER_MODE:'server',GP_S1B_DELIVERY_PROBE:''})
   } finally {await cleanup(dir);entry.cleanup=JSON.parse(fs.readFileSync(session)).cleanup;save()}
  }
  results.rows.g={status:'NEEDS-LIVE-RUN',reason:'DW-15-1240 open',command:'node integration-tests/manual/story-3-3-r9-runner.cjs --run --json'}
 } finally {await redis.quit();save()}
}
main().catch(e=>{console.log(JSON.stringify({code:e.code||e.name}));process.exitCode=1})
