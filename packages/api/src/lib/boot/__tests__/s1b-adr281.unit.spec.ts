import { resolve } from "node:path"
import { readFileSync, mkdtempSync, writeFileSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
const collectorPath=resolve(__dirname,"../../../../../../integration-tests/manual/story-3-3-r9-s1b.cjs")
const api=require(process.env.GP_S1B_COLLECTOR_UNDER_TEST || collectorPath)
describe("ADR-281 kolektor",()=>{
  it("KU-281.5: kolumny INSERT UPDATE DELETE bez wartości; nieznany zapis pozostaje niezmierzony",()=>{
    expect(api.writeColumns(`insert into region_country ("iso_2", name) values ('secret', ?)`)).toEqual({operation:"insert",columns_written:["iso_2","name"],columns_measured:true})
    expect(api.writeColumns(`update region_country set "region_id" = ?, name = 'secret' where iso_2 = ?`)).toMatchObject({operation:"update",columns_written:["name","region_id"],columns_measured:true})
    expect(api.writeColumns('delete from region_country where iso_2 = ?')).toMatchObject({operation:"delete",columns_written:[],columns_measured:true})
    expect(api.writeColumns('insert into region_country select * from input')).toMatchObject({columns_measured:false})
    expect(api.writeColumns('with input as (select 1) update region_country set region_id = ?')).toMatchObject({columns_measured:false})
  })
  it("KU-281.2b/7: brak pisarza nie udaje pomiaru; rejestracja modułów mierzona w kontenerze",async()=>{
    const c=api.createCollector({runId:"r14"})
    class PG {async _query(_c:any,_q:any){}}
    c.instrumentClient(PG)
    await new PG()._query({}, {sql:"select * from locale"})
    expect(c.document().not_measured).toContain("writer_unresolved")
    const f=c.wrapCallbacks({f2Begin(){}})
    f.f2Begin({resolve:(key:string)=>key==="translation"?{}:undefined})
    expect(c.document()).toMatchObject({translation_module_loaded:true,rbac_module_loaded:false})
  })
  it("KU-281.9: acquire podczas F4 odczytuje hook przed końcem callbacka",async()=>{
    let installed=false
    const c=api.createCollector({runId:"r14",hookState:()=>installed})
    class PG {async acquireConnection(){return {}};async _query(_c:any,_q:any){}}
    c.instrumentClient(PG);const db=new PG()
    const f=c.wrapCallbacks({async f4(){installed=true;const conn=await db.acquireConnection();await db._query(conn,{sql:"select * from sales_channel"})}})
    await f.f4({resolve:()=>({client:db})})
    expect(c.document().queries[0]).toMatchObject({phase:"F4",armed:true})
    expect(c.document().acquires[0].armed).toBe(true)
  })
  it("KU-281.10: propozycja wskazuje reguły odmowy i nie modyfikuje fragmentu",()=>{
    const fragment=resolve(__dirname,"../../../../../../../../_bmad-output/releases/v1.17.0/implementation-artifacts/evidence/populacje/sm-1-powierzchnie.d/admin-core.json")
    const before=readFileSync(fragment,"utf8")
    const capture={queries:[{phase:"F1",armed:false,tables:["translation"],pool:{source:"shared_pg_connection"},operation:"update",columns_written:["region_id"],columns_measured:true,writer:null}]}
    const dir=mkdtempSync(resolve(tmpdir(),"gp-r14-proposal-")),owned=resolve(dir,"fragment.json")
    try {
      writeFileSync(owned,before)
      expect(api.proposeBootTables(capture,owned).entries[0].inadmissible).toEqual(expect.arrayContaining(["R-D1","R-D4","R-D5"]))
      expect(readFileSync(owned,"utf8")).toBe(before)
      expect(readFileSync(fragment,"utf8")).toBe(before)
    } finally {rmSync(dir,{recursive:true,force:true})}
  })
  it("KU-281.2: natywny loader zachowuje ramkę pisarza przez granicę async",async()=>{
    const root=resolve(__dirname,"../../../../../..")
    const file=resolve(root,"node_modules/@medusajs/region/dist/loaders/defaults.js")
    const c=api.createCollector({runId:"async"})
    class PG {async _query(_c:any,_q:any){}}
    c.instrumentClient(PG)
    const native={default:async()=>{await Promise.resolve();await new PG()._query({}, {sql:"select * from region_country"})}}
    c.instrumentNative(native,file)
    await native.default()
    expect(c.document().queries[0].writer).toMatchObject({package:"@medusajs/region",file:"dist/loaders/defaults.js",version:"2.14.2"})
    expect(c.document().not_measured).not.toContain("writer_unresolved")
  })
  it("KU-281.3 P2: suma listy i każdej obserwowanej tabeli na puli shared",async()=>{
    const {catalogGuard}=require(resolve(__dirname,"../../../../../../integration-tests/evidence/story-3-3-r14/guards.cjs"))
    const query=jest.fn(async(_sql:any,args:any)=>({rows:args[0].map((relname:string)=>({relname,relrowsecurity:relname==="tax_provider",relforcerowsecurity:false,has_market_column:false}))}))
    const capture={capture_run_id:"r14",queries:[
      {armed:false,tables:["tax_provider","unlisted"],pool:{source:"shared_pg_connection"}},
      {armed:false,tables:["workflow_execution"],pool:{source:"module_dedicated_pool"}},
      {armed:true,tables:["after_hook"],pool:{source:"shared_pg_connection"}}]}
    const guard=await catalogGuard({query},[{table:"currency"}],capture)
    expect(query.mock.calls[0][1][0]).toEqual(["currency","tax_provider","unlisted"])
    expect(guard).toMatchObject({capture_run_id:"r14",status:"FAIL"})
  })
  it("exec korzysta z hooka badanego built runtime zamiast drugiej kopii źródłowej",async()=>{
    const source=readFileSync(resolve(__dirname,"../../../../../../integration-tests/manual/story-3-3-r9-s1b-exec.ts"),"utf8")
    const ts=require("typescript")
    const {runInNewContext}=require("node:vm")
    const compiled=ts.transpileModule(source,{compilerOptions:{module:ts.ModuleKind.CommonJS,target:ts.ScriptTarget.ES2020}}).outputText
    const exports:any={},db={},write=jest.fn(),cwd="/tmp/gp-r14-runtime/.medusa/server"
    runInNewContext(compiled,{exports,module:{exports},process:{cwd:()=>cwd,stdout:{write}},require:(id:string)=>{
      if(id==="node:path") return require("node:path")
      if(id==="@medusajs/framework/utils") return {ContainerRegistrationKeys:{PG_CONNECTION:"__pg_connection__"}}
      if(id===resolve(cwd,"packages/api/src/lib/rls-pool-hook")) return {isRlsPoolHookInstalled:(actual:any)=>actual===db}
      if(id.includes("rls-pool-hook")) return {isRlsPoolHookInstalled:()=>false}
      throw Error("unexpected probe import")
    }})
    await expect(exports.default({container:{resolve:()=>db}})).resolves.toBeUndefined()
    expect(write).toHaveBeenCalledWith("GP_S1B_EXEC_HOOK_CONFIRMED\n")
  })
})
