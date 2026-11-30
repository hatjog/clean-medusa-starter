const fs=require('node:fs'),path=require('node:path'),{randomBytes}=require('node:crypto')
const {Client}=require('pg')
function uri(name,base='GP_MERCUR_DATABASE_URL') {
  const u=new URL(process.env[base]);u.pathname='/'+name;return u.href
}
async function connected(name,fn) {
  const c=new Client({connectionString:uri(name),connectionTimeoutMillis:5000})
  try {await c.connect();return await fn(c)} finally {await c.end()}
}
async function clone(dir) {
  fs.mkdirSync(dir,{recursive:true})
  const suffix=randomBytes(6).toString('hex')
  const doc={names:['gp_story_33_r14_'+suffix+'_test','gp_story_core_33_r14_'+suffix+'_test'],created:[],status:'NEEDS-LIVE-RUN',cleanup:[]}
  fs.writeFileSync(path.join(dir,'clone.json'),JSON.stringify(doc,null,2)+'\n')
  try {
    await connected('postgres',async c=>{
      await c.query('SET statement_timeout=10000')
      for (let i=0;i<2;i++) {
        await c.query(`CREATE DATABASE "${doc.names[i]}" TEMPLATE "${i?'gp_core_pg_test':'gp_mercur_pg_test'}"`)
        doc.created.push(doc.names[i])
      }
    })
    doc.status='CLONED'
    return doc
  } finally {fs.writeFileSync(path.join(dir,'clone.json'),JSON.stringify(doc,null,2)+'\n')}
}
async function cleanup(dir) {
  const file=path.join(dir,'clone.json'), doc=JSON.parse(fs.readFileSync(file,'utf8'))
  await connected('postgres',async c=>{
    await c.query('SET statement_timeout=60000')
    for (const name of doc.created) {
      if (!/^gp_story_(?:core_)?33_r14_[0-9a-f]{12}_test$/.test(name)) throw Error('owned_clone_required')
      if(doc.cleanup.some(item=>item.database===name&&item.status==='DROPPED')) continue
      try {await c.query(`DROP DATABASE "${name}"`);doc.cleanup.push({database:name,status:'DROPPED',force:false})}
      catch(e) {doc.cleanup.push({database:name,status:'NEEDS-LIVE-RUN',code:e.code})}
    }
  })
  fs.writeFileSync(file,JSON.stringify(doc,null,2)+'\n')
}
module.exports={uri,connected,clone,cleanup}
