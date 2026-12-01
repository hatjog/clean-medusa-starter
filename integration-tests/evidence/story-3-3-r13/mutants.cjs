const fs=require('node:fs'),path=require('node:path'),os=require('node:os'),{spawnSync}=require('node:child_process')
const root=process.cwd(), output=process.env.GP_R12_EVIDENCE
const source=fs.readFileSync('integration-tests/manual/story-3-3-r9-s1b.cjs','utf8')
const fragment=path.resolve(root,'../../_bmad-output/releases/v1.17.0/implementation-artifacts/evidence/populacje/sm-1-powierzchnie.d/admin-core.json')
const specs=[
  ['ku280-1-query','Client.prototype._query','Client.prototype.query','NODE_OPTIONS preload'],
  ['ku280-2-pool','const row=recordQuery(connection,typeof data','const row=recordQuery(this,typeof data','KU-280.1/2'],
  ['ku280-3-completeness',"missing.push('acquire_without_observed_query')",'void 0','KU-280.3'],
  ['ku280-4-list','bootPhaseTables(fragmentPath)','bootPhaseTables()','KU-280.4/6'],
  ['ku280-8-enqueue','for (const job of jobs)','for (const job of [])','KU-280.8/9'],
]
const results=[]
for (const [name,needle,replacement,pattern] of specs) {
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),'gp-r13-mutant-'))
  try {
    if(!source.includes(needle)) throw Error('mutation_target_missing')
    const file=path.join(dir,'collector.cjs')
    fs.writeFileSync(file,source.replaceAll(needle,replacement))
    const r=spawnSync('pnpm',['run','test:unit','packages/api/src/lib/boot/__tests__/s1b-collector.unit.spec.ts','--testNamePattern',pattern],
      {cwd:root,env:{...process.env,GP_S1B_COLLECTOR_UNDER_TEST:file,GP_S1B_ADMIN_CORE_FRAGMENT:fragment},encoding:'utf8',timeout:90000})
    fs.writeFileSync(path.join(output,name+'-red.log'),(r.stdout||'')+(r.stderr||'')+'\nrc='+r.status+'\n')
    results.push({name,rc:r.status,killed:r.status!==0&&r.status!==null&&!r.error})
  } finally {fs.rmSync(dir,{recursive:true,force:true})}
}
fs.writeFileSync(path.join(output,'mutants.json'),JSON.stringify(results,null,2)+'\n')
if(results.some(r=>!r.killed)) process.exitCode=1
