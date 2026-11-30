// KU-280.9: rzeczywisty loader i pin integralności w prywatnej kopii /tmp.
const fs=require('node:fs'),path=require('node:path'),os=require('node:os'),{createHash}=require('node:crypto')
function prepareMutant() {
 const root=fs.mkdtempSync(path.join(os.tmpdir(),'gp-r14-order-')),modules=path.join(root,'node_modules')
 const originalPackage=fs.realpathSync(require.resolve('@medusajs/medusa/package.json'))
 const source=path.dirname(originalPackage),dependencies=path.resolve(source,'../..')
 fs.mkdirSync(path.join(modules,'@medusajs'),{recursive:true})
 for(const name of fs.readdirSync(dependencies)) {
  if(name==='@medusajs') {
   for(const pkg of fs.readdirSync(path.join(dependencies,name))) {
    if(pkg!=='medusa') fs.symlinkSync(path.join(dependencies,name,pkg),path.join(modules,name,pkg),'dir')
   }
  } else fs.symlinkSync(path.join(dependencies,name),path.join(modules,name),'dir')
 }
 const target=path.join(modules,'@medusajs/medusa')
 fs.cpSync(source,target,{recursive:true,dereference:false})
 const originalLoader=path.join(source,'dist/loaders/index.js'),loader=path.join(target,'dist/loaders/index.js')
 let text=fs.readFileSync(loader,'utf8')
 const defaults='    const { createDefaultsWorkflow } = await import("@medusajs/core-flows");\n    await createDefaultsWorkflow(container).run();\n'
 if(!text.includes(defaults)||!text.includes('    gp.f2Begin(container);')) throw Error('order_mutant_source_drift')
 text=text.replace(defaults,'').replace('    gp.f2Begin(container);','    global.__gpS1bInstrumentBus(container);\n'+defaults+'    gp.f2Begin(container);')
 fs.writeFileSync(loader,text)
 const hash=createHash('sha256').update(text).digest('hex')
 const pins=JSON.parse(fs.readFileSync(path.resolve('packages/api/src/lib/boot/core-boot-patch-integrity.json'),'utf8'))
 pins.find(p=>p.package==='@medusajs/medusa').sha256=hash
 const integrity=path.join(root,'core-boot-patch-integrity.json');fs.writeFileSync(integrity,JSON.stringify(pins,null,2))
 const preload=path.join(root,'preload.cjs')
 fs.writeFileSync(preload,`const Module=require('node:module');const resolve=Module._resolveFilename;
Module._resolveFilename=function(...args){let file;
try {file=resolve.apply(this,args)} catch(error) {
 if(!args[1]?.filename?.startsWith(${JSON.stringify(target+'/')}))throw error;
 const original=${JSON.stringify(source)}+args[1].filename.slice(${target.length});
 file=Module.createRequire(original).resolve(args[0]);
}
if(file===${JSON.stringify(originalPackage)})return ${JSON.stringify(path.join(target,'package.json'))};
if(file===${JSON.stringify(originalLoader)})return ${JSON.stringify(loader)};
if(file.endsWith('/core-boot-patch-integrity.json'))return ${JSON.stringify(integrity)};
return file;};\n`)
 return {root,preload,evidence:{schema:'gp.s1b.order-mutant/1',original_sha256:createHash('sha256').update(fs.readFileSync(originalLoader)).digest('hex'),mutant_sha256:hash,
   integrity_copy_updated:pins.find(p=>p.package==='@medusajs/medusa').sha256===hash,mutation:'createDefaults before f2Begin; collector bus instrumented before emission; package copy and integrity in /tmp'}}
}
module.exports={prepareMutant}
