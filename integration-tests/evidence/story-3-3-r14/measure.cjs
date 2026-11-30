const fs=require('node:fs'),path=require('node:path'),{spawn}=require('node:child_process')
const {connected}=require('./owned.cjs'),{template,catalogGuard}=require('./guards.cjs')
function run(file,env) {return new Promise(resolve=>{const c=spawn(process.execPath,[file],{cwd:process.cwd(),env,stdio:'ignore'});c.on('error',()=>resolve(1));c.on('exit',code=>resolve(code))})}
async function measure(dir,session,options={}) {
 fs.mkdirSync(dir,{recursive:true})
 const env={...process.env,GP_R12_SESSION:session,GP_R12_EVIDENCE:dir,GP_R12_PORT:'19039',GP_R12_DURATION_MS:'360000',GP_S1B_SHUTDOWN_GRACE_MS:'30000',GP_S1B_STOP_AFTER_F5:'1',...options}
 const rc=await run(path.resolve('integration-tests/evidence/story-3-3-r12/measure-owned.cjs'),env)
 const docs=fs.readdirSync(dir).filter(n=>/^owned-server\.\d+\.json$/.test(n)).map(n=>({file:n,...JSON.parse(fs.readFileSync(path.join(dir,n)))}))
 const capture=docs.sort((a,b)=>(b.phases?.length||0)-(a.phases?.length||0)||(b.queries?.length||0)-(a.queries?.length||0))[0]
 const names=JSON.parse(fs.readFileSync(session)).names
 const guard=await connected(names[0],c=>catalogGuard(c,template().boot_phase_tables,capture||{capture_run_id:null,queries:[]}))
 fs.writeFileSync(path.join(dir,'boot-tables-guard.json'),JSON.stringify(guard,null,2)+'\n')
 const logFile=path.join(dir,'owned-server.log')
 if(fs.existsSync(logFile)) fs.writeFileSync(logFile,fs.readFileSync(logFile,'utf8').replace(/(postgres(?:ql)?:\/\/[^:/\s]+):[^@\s]*@/g,'$1@'))
 const summary={rc,capture:capture?.file,run_id:capture?.capture_run_id,pid:capture?.pid,
   armed:capture?.armed,status:capture?.status,not_measured:capture?.not_measured,outside:capture?.pre_F4_relations_outside_closed_list,
   guard:guard.status,phases:capture?.phases,events:capture?.events,translation_module_loaded:capture?.translation_module_loaded,rbac_module_loaded:capture?.rbac_module_loaded}
 fs.writeFileSync(path.join(dir,'summary.json'),JSON.stringify(summary,null,2)+'\n')
 return summary
}
module.exports={measure}
