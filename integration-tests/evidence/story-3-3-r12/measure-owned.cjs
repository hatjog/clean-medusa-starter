const {Client} = require(process.cwd() + "/node_modules/pg")
const fs = require("node:fs"), path = require("node:path"), {spawnSync} = require("node:child_process"), {randomUUID} = require("node:crypto")
function measurementOptions(env) {
  const workerMode=env.GP_R12_WORKER_MODE||'server', seeded=env.GP_R12_EXPECT_SEEDED==='1'
  const mode=env.GP_R12_MODE||(workerMode==='worker'?'worker':'start'), port=Number(env.GP_R12_PORT||19037)
  if (!['server','shared','worker'].includes(workerMode) || !['start','worker','develop','exec'].includes(mode)) throw Error('worker_mode_refused')
  if (!Number.isInteger(port)||port<1024||port>65535||port===9002) throw Error('port_refused')
  if (!env.GP_R12_REDIS_URL) throw Error('isolated_redis_required')
  if (mode==='exec' && workerMode!=='server') throw Error('exec_requires_server')
  if (env.GP_R12_EXPECT_SEEDED && env.GP_R12_EXPECT_SEEDED!=='1') throw Error('seeded_flag_refused')
  return {workerMode,seeded,mode,port}
}
module.exports={measurementOptions}
async function main() {
  const root = process.cwd(), out = process.env.GP_R12_EVIDENCE || path.resolve(root, "../../_bmad-output/releases/v1.17.0/implementation-artifacts/evidence/3-3/r12")
  fs.mkdirSync(out, {recursive:true})
  const d = JSON.parse(fs.readFileSync(process.env.GP_R12_SESSION || "integration-tests/evidence/story-3-3-r12/clone.json"))
  if (d.status !== "CLONED" || d.names.some(n => !/^gp_story_.*_test$/.test(n))) throw Error("clone_required")
  const env = {...process.env, GP_INSTANCE_ID:"gp-test", GP_CONFIG_ROOT:path.resolve(root,"../config"), NODE_ENV:"production", XDG_CONFIG_HOME:fs.mkdtempSync("/tmp/gp-r12-xdg-")}
  const {workerMode,seeded,mode,port}=measurementOptions(env)
  if (env.GP_R12_REDIS_URL) env.REDIS_URL = env.GP_R12_REDIS_URL
  for (const [key, base, index] of [["DATABASE_URL","GP_MERCUR_DATABASE_URL",0],["GP_MERCUR_DATABASE_URL","GP_MERCUR_DATABASE_URL",0],["GP_CORE_DATABASE_URL","GP_CORE_DATABASE_URL",1]]) {
    const u = new URL(process.env[base]); u.pathname = "/" + d.names[index]; env[key] = u.href
  }
  for (const [key, role, secret] of [["GP_AUTH_IDENTITY_DATABASE_URL","gp_auth_identity","GP_AUTH_IDENTITY_DATABASE_PASSWORD"],["GP_WORKFLOW_ENGINE_DATABASE_URL","gp_workflow_engine","GP_WORKFLOW_ENGINE_DATABASE_PASSWORD"]]) {
    if (!env[secret]) throw Error("dedicated_secret_required")
    const u = new URL(env.DATABASE_URL); u.username = role; u.password = env[secret]; env[key] = u.href
  }
  env.GP_RLS_HOOK_RUNTIME_REGISTRY_RUN_ID = randomUUID()
  env.GP_SMOKE_JOB_TRIGGERS = "1"
  delete env.GP_RLS_HOOK_OBSERVATION_MODE; delete env.GP_RLS_HOOK_OBSERVATION_OUT
  const net = require("node:net")
  await new Promise((ok,no)=>{const s=net.createServer();s.once("error",no);s.listen(port,"127.0.0.1",()=>s.close(ok))})
  const c = new Client({connectionString:env.DATABASE_URL,connectionTimeoutMillis:5000})
  const summary = {schema:"gp.story33.r13.measurement/1",capture_run_id:env.GP_RLS_HOOK_RUNTIME_REGISTRY_RUN_ID,databases:d.names,port,mode,worker_mode:workerMode,expect_seeded:seeded,probe_run:!!env.GP_S1B_DELIVERY_PROBE,built_checkout:path.join(root,".medusa/server")}
  try {
    await c.connect()
    summary.before = (await c.query("SELECT (SELECT count(*) FROM store) AS stores, (SELECT count(*) FROM sales_channel) AS sales_channels, (SELECT count(*) FROM api_key) AS api_keys")).rows[0]
    if (!seeded && Object.values(summary.before).some(n=>n!=="0")) throw Error("defaults_not_empty")
  } finally {await c.end()}
  fs.writeFileSync(path.join(out,"measurement.json"),JSON.stringify(summary,null,2)+"\n")
  const log = fs.openSync(path.join(out,"owned-server.log"),"w")
  const r = spawnSync(process.execPath,[path.join(root,"integration-tests/manual/story-3-3-r9-s1b.cjs"),"--mode",mode,"--worker-mode",workerMode,"--port",String(port),"--duration-ms",env.GP_R12_DURATION_MS || "60000","--out",path.join(out,"owned-server.json")],{cwd:mode==='develop'?root:path.join(root,".medusa/server"),env,stdio:["ignore",log,log]})
  fs.closeSync(log)
  summary.collector_rc = r.status
  fs.writeFileSync(path.join(out,"measurement.json"),JSON.stringify(summary,null,2)+"\n")
  console.log(JSON.stringify(summary))
  process.exitCode = r.status
}
if (require.main === module) main().catch(e=>{console.log(JSON.stringify({status:"NEEDS-LIVE-RUN",code:e.code||e.name}));process.exitCode=3})
