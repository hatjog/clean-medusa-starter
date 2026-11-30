const fs=require('node:fs'),path=require('node:path')
const {clone,cleanup,connected}=require('./owned.cjs')
const {catalogGuard}=require('./guards.cjs')
const {bootPhaseTables}=require('../../manual/story-3-3-r9-s1b.cjs')
async function main() {
  const dir=process.env.GP_R12_EVIDENCE
  const d=await clone(dir), tables=bootPhaseTables()
  try {
    await connected(d.names[0],async c=>{
      const base=await catalogGuard(c,tables,'r13-p2')
      fs.writeFileSync(path.join(dir,'boot-tables-guard.json'),JSON.stringify(base,null,2)+'\n')
      if (base.status!=='PASS') throw Error('P2_baseline_failed')
      for (const [name,sql] of [['rls','ALTER TABLE store_currency ENABLE ROW LEVEL SECURITY'],['market-column','ALTER TABLE price_preference ADD COLUMN market_id text']]) {
        await c.query('BEGIN')
        try {
          await c.query(sql)
          const result=await catalogGuard(c,tables,'r13-p2')
          fs.writeFileSync(path.join(dir,'mutant-'+name+'.json'),JSON.stringify(result,null,2)+'\n')
          if (result.status!=='FAIL') throw Error('P2_mutant_escaped')
        } finally {await c.query('ROLLBACK')}
      }
    })
  } finally {await cleanup(dir)}
}
main().catch(e=>{console.log(JSON.stringify({status:'NEEDS-LIVE-RUN',code:e.code||e.message}));process.exitCode=3})
