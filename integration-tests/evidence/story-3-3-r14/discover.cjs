// Pomiar kolumn na własnym klonie; nigdy nie zapisuje listy dopuszczeń.
const fs=require('node:fs'),path=require('node:path'),{spawnSync}=require('node:child_process')
const {clone,cleanup,connected}=require('./owned.cjs')
async function main() {
  const out=process.env.GP_R12_EVIDENCE
  if(!out) throw Error('evidence_required')
  const d=await clone(out)
  try {
    await connected(d.names[0],async c=>{
      for(const table of ['rbac_role_policy','rbac_role_parent','rbac_policy','rbac_role','region_country','currency','locale','tax_provider','payment_provider','fulfillment_provider','notification_provider']) {
        await c.query('DELETE FROM "'+table+'"')
      }
    })
    const r=spawnSync(process.execPath,[path.resolve('integration-tests/evidence/story-3-3-r12/measure-owned.cjs')],{
      env:{...process.env,GP_R12_SESSION:path.join(out,'clone.json'),GP_R12_DURATION_MS:'240000',GP_R12_WORKER_MODE:'shared',GP_R12_PORT:'19038'},stdio:'ignore'})
    fs.writeFileSync(path.join(out,'exit.json'),JSON.stringify({rc:r.status})+'\n')
  } finally {await cleanup(out)}
}
main().catch(e=>{console.log(JSON.stringify({code:e.code||e.name}));process.exitCode=1})
