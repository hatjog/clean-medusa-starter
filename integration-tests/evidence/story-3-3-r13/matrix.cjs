// Bramka wejściowa macierzy (a). Dalsze wiersze po rozstrzygnięciu STOP w story.
// Każdy pomiar kończy kontrola P2 i DROP bez FORCE.
const fs=require('node:fs'),path=require('node:path'),{spawn}=require('node:child_process')
const Redis=require('ioredis')
const {clone,cleanup,connected}=require('./owned.cjs')
const {catalogGuard,verifyCoreDefaults}=require('./guards.cjs')
const {bootPhaseTables}=require('../../manual/story-3-3-r9-s1b.cjs')
const root=process.cwd(), out=process.env.GP_R12_EVIDENCE
function run(file,env) {
  return new Promise(resolve=>{const c=spawn(process.execPath,[file],{cwd:root,env,stdio:'ignore'});c.on('error',()=>resolve(1));c.on('exit',code=>resolve(code))})
}
async function measure(dir,session,options) {
  fs.mkdirSync(dir,{recursive:true})
  const env={...process.env,GP_R12_SESSION:session,GP_R12_EVIDENCE:dir,GP_R12_PORT:'19037',GP_R12_DURATION_MS:'120000',...options}
  const rc=await run(path.join(root,'integration-tests/evidence/story-3-3-r12/measure-owned.cjs'),env)
  const m=JSON.parse(fs.readFileSync(path.join(dir,'measurement.json')))
  const captures=fs.readdirSync(dir).filter(n=>/^owned-server\.\d+\.json$/.test(n)).map(n=>({file:n,...JSON.parse(fs.readFileSync(path.join(dir,n)))}))
  const capture=captures.find(c=>c.armed) || captures[0]
  const names=JSON.parse(fs.readFileSync(session)).names
  const guard=await connected(names[0],c=>catalogGuard(c,bootPhaseTables(),m.capture_run_id))
  fs.writeFileSync(path.join(dir,'boot-tables-guard.json'),JSON.stringify(guard,null,2)+'\n')
  const summary={rc,capture:capture?.file,run_id:m.capture_run_id,pid:capture?.pid,
    status:capture?.status,probe_run:capture?.probe_run,armed:capture?.armed,
    outside:capture?.pre_F4_relations_outside_closed_list,not_measured:capture?.not_measured,
    queries:capture?.queries.length,acquires:capture?.acquires.length,guard:guard.status,
    events:capture?.events}
  // Logi produktu mogą zawierać dane połączenia w ścieżkach błędów; nigdy nie zapisujemy haseł.
  const logFile=path.join(dir,'owned-server.log')
  if(fs.existsSync(logFile)) fs.writeFileSync(logFile,fs.readFileSync(logFile,'utf8').replace(/(postgres(?:ql)?:\/\/[^:/\s]+):[^@\s]*@/g,'$1@'))
  fs.writeFileSync(path.join(dir,'summary.json'),JSON.stringify(summary,null,2)+'\n')
  return summary
}
async function main() {
  if (!out || verifyCoreDefaults().status!=='PASS') throw Error('measurement_config_or_pins_invalid')
  const redis=new Redis(process.env.GP_R12_REDIS_URL)
  const results={schema:'gp.story33.r13.matrix/1',rows:{}}
  try {
    const size=await redis.dbsize()
    if(size!==0) throw Error('isolated_redis_not_empty')
    results.redis={isolated_instance:true,port:16390,initial_dbsize:size}
    const dir=path.join(out,'a-shared'), d=await clone(dir), session=path.join(dir,'clone.json')
    try {
      const a=await measure(dir,session,{GP_R12_WORKER_MODE:'shared',GP_S1B_DELIVERY_PROBE:''})
      results.rows.a=a
      if(a.outside?.length) {results.status='STOP_OUTSIDE_P1';process.exitCode=1;return}
      results.status='NEEDS-LIVE-RUN'
      process.exitCode=3
    } finally {await cleanup(dir)}
  } finally {
    await redis.quit()
    fs.writeFileSync(path.join(out,'live-summary.json'),JSON.stringify(results,null,2)+'\n')
  }
}
module.exports={measure}
if(require.main===module) main().catch(e=>{console.log(JSON.stringify({status:'NEEDS-LIVE-RUN',code:e.code||e.message}));process.exitCode=3})
