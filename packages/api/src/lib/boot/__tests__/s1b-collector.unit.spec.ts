import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { join, resolve } from "node:path"
import { tmpdir } from "node:os"
import { execFileSync } from "node:child_process"
import { EventEmitter } from "node:events"
import { RlsMarketContextRequiredError } from "../../rls-pool-hook"
const { targets, createCollector, launch, summarizeCaptures, ownedProcessShutdown } = require(process.env.GP_S1B_COLLECTOR_UNDER_TEST || resolve(__dirname, "../../../../../../integration-tests/manual/story-3-3-r9-s1b.cjs"))

describe("ADR-280 P4", () => {
  it("KU-280.4/6: źródło listy to fragment, a fazy są rozłączne", async () => {
    const dir=mkdtempSync(join(tmpdir(),"gp-boot-tables-"))
    try {
      const source=resolve(__dirname,"../../../../../../../../_bmad-output/releases/v1.17.0/implementation-artifacts/evidence/populacje/sm-1-powierzchnie.d/admin-core.json")
      for (const table of ["store_currency","price_preference","publishable_api_key_sales_channel"]) {
        const fragment=JSON.parse(readFileSync(source,"utf8"))
        const template=fragment.surfaces.find((r: any)=>r.name==="admin-core:module-loaders").template
        template.boot_phase_tables=template.boot_phase_tables.filter((e: any)=>e.phase!=="createDefaults" || e.table!==table)
        const file=join(dir,"fragment.json");writeFileSync(file,JSON.stringify(fragment))
        const c=createCollector({runId:"fragment",fragmentPath:file})
        class PG {async _query(_connection: unknown,_data: unknown){}}
        c.instrumentClient(PG)
        const f=c.wrapCallbacks({f2End(){},async f3(){}})
        f.f2End();await new PG()._query({}, {sql:"select * from "+table})
        expect(c.document().pre_F4_relations_outside_closed_list).toEqual([table])
        await f.f3();await new PG()._query({}, {sql:"select * from store"})
        expect(c.document().pre_F4_relations_outside_closed_list).toContain("store")
      }
    } finally {rmSync(dir,{recursive:true,force:true})}
  })
  it("KU-280.12: SHA-256 sześciu plików core-flows i mutant jednego bajtu", () => {
    const root=resolve(__dirname,"../../../../../..")
    const {verifyCoreDefaults} = require(resolve(root,"integration-tests/evidence/story-3-3-r13/guards.cjs"))
    expect(verifyCoreDefaults()).toMatchObject({status:"PASS",mismatches:[]})
    const dir=mkdtempSync(join(tmpdir(),"gp-core-pin-"))
    try {
      const source=join(root,"integration-tests/evidence/story-3-3-r13/core-defaults-sha256.json")
      const pins=JSON.parse(readFileSync(source,"utf8"))
      const key=Object.keys(pins.files).find(k=>k.endsWith("/create-stores.js"))!
      pins.files[key]="0".repeat(64)
      const mutated=join(dir,"pins.json");writeFileSync(mutated,JSON.stringify(pins))
      expect(verifyCoreDefaults(mutated)).toMatchObject({status:"FAIL",mismatches:[key]})
    } finally {rmSync(dir,{recursive:true,force:true})}
  })
  it("KU-280.8/9: sonda rejestruje odbiorcę, enqueue i uzbrojoną dostawę", async () => {
    const handlers = new Map<string, any[]>()
    const bus: any = { eventToSubscribersMap: handlers,
      subscribe(name: string, handler: any) { handlers.set(name,[...(handlers.get(name)||[]), handler]) },
      queue_: { async addBulk(jobs: any[]) {return jobs} },
      async emit(e: any) { if (handlers.get(e.name)?.length) await this.queue_.addBulk([{name:e.name}]) },
    }
    const c = createCollector({runId:"probe",workerMode:"shared",deliveryProbe:"store.store.created"})
    const filtered: string[]=[]
    const f = c.wrapCallbacks({f2Begin(){
      const subscribe=bus.subscribe
      bus.subscribe=(name: string,...args: any[])=>{filtered.push(name);return subscribe.call(bus,name,...args)}
    }, f2End(){}, async f4(){}, f5(){}})
    const container = {resolve: () => bus}
    f.f2Begin(container); f.f2End(container)
    expect(filtered).toContain("store.store.created")
    await bus.emit({name:"store.store.created"})
    await f.f4(container); f.f5(container)
    await handlers.get("store.store.created")?.[0]({name:"store.store.created"})
    const doc = c.document()
    expect(doc.probe_run).toBe(true)
    expect(doc.events).toEqual(expect.arrayContaining([
      expect.objectContaining({operation:"emit",recipients:1,wildcard_recipients:0}),
      expect.objectContaining({operation:"enqueue",event:"store.store.created"}),
      expect.objectContaining({operation:"deliver",armed:true,workerMode:"shared",pid:process.pid}),
    ]))
    expect(doc.not_measured).not.toContain("recipient_enqueue_mismatch")
  })
  it("measure-owned przyjmuje worker, drugi boot, develop i exec oraz odmawia 9002", () => {
    const {measurementOptions} = require(resolve(__dirname,"../../../../../../integration-tests/evidence/story-3-3-r12/measure-owned.cjs"))
    for (const worker of ["shared","server","worker"]) {
      expect(measurementOptions({GP_R12_WORKER_MODE:worker,GP_R12_EXPECT_SEEDED:"1",GP_R12_REDIS_URL:"redis://localhost:16390/0"}))
        .toMatchObject({workerMode:worker,seeded:true,mode:worker==="worker"?"worker":"start",port:19037})
    }
    for (const mode of ["develop","exec"]) expect(measurementOptions({GP_R12_MODE:mode,GP_R12_REDIS_URL:"redis://localhost:16390/0"}).mode).toBe(mode)
    expect(() => measurementOptions({GP_R12_PORT:"9002"})).toThrow()
  })
  it("KU-280.1/2: raw omijający query i transakcja dziedziczą pulę połączenia", async () => {
    const c = createCollector({runId:"raw"})
    const connection = {}
    class PG {
      async acquireConnection() { return connection }
      async _query(_connection: unknown, _data: unknown) { return {rows:[]} }
      async query(conn: unknown, data: unknown) { return this._query(conn,data) }
    }
    c.instrumentClient(PG)
    const db = new PG()
    await c.wrapCallbacks({async f4() {}}).f4({resolve: () => ({client:db})})
    const conn = await db.acquireConnection()
    await Object.create(db)._query(conn,{sql:"insert into store_currency(id) values ('secret')"})
    const d = c.document()
    expect(d.queries).toHaveLength(1)
    expect(d.acquires[0].query_count).toBe(1)
    expect(d.queries[0]).toMatchObject({tables:["store_currency"],pool:{id:d.acquires[0].pool.id,source:"shared_pg_connection"}})
    expect(JSON.stringify(d)).not.toContain("secret")
  })
  it("KU-280.3: acquire bez zapytania wymusza NEEDS-LIVE-RUN mimo ukończonego F5", async () => {
    const c = createCollector({runId:"missing"})
    class PG { async acquireConnection() {return {}} }
    c.instrumentClient(PG)
    await new PG().acquireConnection()
    const f = c.wrapCallbacks({async f4() {}, f5() {}})
    await f.f4({resolve(){}}); f.f5()
    expect(c.document().not_measured).toContain("acquire_without_observed_query")
    expect(c.document().status).toBe("NEEDS-LIVE-RUN")
  })
  it("P4(b): pg hook_control bez celu tabelowego", () => {
    const c = createCollector({runId:"pg"})
    class PG {query(_sql: unknown) {return {rows:[]}}}
    c.instrumentPg(PG)
    new PG().query("SELECT set_config('app.gp_market_id','secret',false)")
    expect(c.document().queries[0]).toMatchObject({kind:"hook_control",tables:[]})
    expect(JSON.stringify(c.document())).not.toContain("secret")
  })
})

describe("S-1b collector r9", () => {
  let dir: string
  beforeEach(() => { dir = mkdtempSync(join(tmpdir(), "gp-s1b-")) })
  afterEach(() => rmSync(dir, { recursive: true, force: true }))
  function fixture() {
    class Client {
      async _query(_connection: unknown, _data: unknown) { return { rows: [] } }
      async acquireConnection() { return {} }
    }
    const output = join(dir, "capture.json")
    const c = createCollector({ output, runId: "unit-run", mode: "start", workerMode: "server", pid: 123 })
    c.instrumentClient(Client)
    const db = new Client()
    const handlers = new Map<string, (...args: unknown[]) => unknown>()
    const bus = { eventToSubscribersMap:new Map(), queue_:{addBulk(_jobs: any[]) {}},
      subscribe: (event: string, handler: any, _context: any) => {handlers.set(event, handler);bus.eventToSubscribersMap.set(event,[handler])},
      emit: (event: any) => {bus.queue_.addBulk([{name:event.name}]);return handlers.get(event.name)?.(event)} }
    const container = { resolve: () => bus }
    const phases = c.wrapCallbacks({ f2Begin() {}, f2End() {}, async f3() {}, async f4() {}, async ready() {}, f5() {} })
    return { c, db, output, container, phases, bus }
  }
  it("captures phases, target tables and calls real client without SQL or values", async () => {
    const h = fixture()
    await h.db._query({}, { sql: "insert into public.sales_channel(name) values ('postgres://u@db/test')", bindings: ["secret-token"] })
    h.phases.f2Begin(h.container)
    h.bus.subscribe("sales_channel.created", () => {}, { subscriberId: "test-receiver" })
    h.phases.f2End(h.container)
    h.bus.emit({ name: "sales_channel.created", data: { secret: "event-secret" } })
    await h.phases.f3(h.container); await h.phases.f4(h.container); const connection = await h.db.acquireConnection(); await h.db._query(connection, {sql:"select 1"})
    await h.phases.ready(h.container); h.phases.f5(h.container)
    const doc = JSON.parse(readFileSync(h.output, "utf8"))
    expect(doc.armed).toBe(true)
    expect(doc.queries[0]).toMatchObject({ phase: "F1", armed: false, tables: ["public.sales_channel"] })
    expect(doc.queries[0].stack.length).toBeGreaterThan(0)
    expect(doc.acquires[0].armed).toBe(true)
    expect(doc.events.map((e: any) => e.operation)).toEqual(["emit", "enqueue", "deliver"])
    expect(doc.status).toBe("NEEDS-LIVE-RUN")
    expect(doc.not_measured).toContain("writer_unresolved")
    for (const secret of ["postgres://", "secret-token", "event-secret"]) expect(JSON.stringify(doc)).not.toContain(secret)
  })
  it("mutant without F4 remains unarmed and outside-table query remains visible", async () => {
    const h = fixture()
    h.phases.f2Begin(h.container); h.phases.f2End(h.container)
    await h.db._query({}, { sql: "select * from voucher_instance" })
    h.phases.f5(h.container)
    expect(h.c.document()).toMatchObject({ armed: false, pre_F4_relations_outside_closed_list: ["voucher_instance"] })
    expect(h.c.document().not_measured).toContain("F4_not_confirmed")
  })
  it("phase rejection is propagated without leaking exception text", async () => {
    const h = fixture()
    const phases = h.c.wrapCallbacks({ async f4() { throw new Error("sensitive-text") } })
    await expect(phases.f4(h.container)).rejects.toThrow("sensitive-text")
    expect(h.c.document().armed).toBe(false)
    expect(readFileSync(h.output, "utf8")).not.toContain("sensitive-text")
  })
  it("intercepts registration performed after loader import exactly once", () => {
    const h = fixture(), loader: any = {}
    h.c.interceptLoader(loader); h.c.interceptLoader(loader)
    loader.__gpBootPhasesCallbacks = { f2Begin() {} }
    loader.__gpBootPhasesCallbacks.f2Begin(h.container)
    expect(h.c.document().phases).toHaveLength(2)
  })
  it("target extraction never treats string/comment text as a table", () => {
    expect(targets("select 'from secret_table' as text -- join secret_token")).toEqual({ tables: [], target_resolution: "tableless" })
    expect(targets('select * from "public"."store" join api_key on true').tables).toEqual(["api_key", "public.store"])
    expect(targets("select * from (select 1)").target_resolution).toBe("unresolved")
    expect(targets("insert into publishable_api_key_sales_channel(id) values ('x') on conflict(id) do update set id=excluded.id").tables)
      .toEqual(["publishable_api_key_sales_channel"])
  })
  it("stale capture, failed phase and abnormal exit never count as current measurement", () => {
    const phases = ["f2Begin", "f2End", "f3", "f4", "ready", "f5"].map(phase => ({ phase, result: "complete" }))
    const doc = { pid: 123, launch_id: "current-launch", capture_run_id: "current-run", armed: true, phases }
    const opts = { launchId: "current-launch", runId: "current-run", exitCode: 0 }
    expect(summarizeCaptures([doc], opts).complete).toBe(true)
    expect(summarizeCaptures([{ ...doc, launch_id: "old-launch" }], opts).complete).toBe(false)
    expect(summarizeCaptures([{ ...doc, capture_run_id: "old-run" }], opts).complete).toBe(false)
    expect(summarizeCaptures([{ ...doc, phases: [...phases, { phase: "ready", result: "failed" }] }], opts).complete).toBe(false)
    expect(summarizeCaptures([doc], { ...opts, exitCode: 1 }).complete).toBe(false)
    expect(summarizeCaptures([doc], { ...opts, forcedKill: true }).complete).toBe(false)
    expect(summarizeCaptures([doc], { ...opts, exitCode: null, signal: "SIGTERM", stoppedByCollector: true }).complete).toBe(true)
    expect(summarizeCaptures([doc], { ...opts, exitCode: null, signal: "SIGTERM", stoppedByCollector: false }).complete).toBe(false)
    expect(summarizeCaptures([{ ...doc, phases: phases.filter(p => p.phase !== "f3") }], opts).complete).toBe(false)
  })
  it("review: comma FROM and DROP TABLE cannot hide relation targets", () => {
    const from = targets("select * from sales_channel, voucher_instance where true")
    expect(from.target_resolution === "unresolved" || from.tables.includes("voucher_instance")).toBe(true)
    const drop = targets("DROP TABLE public.voucher_instance")
    expect(drop.target_resolution === "unresolved" || drop.tables.includes("public.voucher_instance")).toBe(true)
    expect(drop.target_resolution).not.toBe("tableless")
  })
  it("review: records rejection by per-instance RLS acquire before prototype invocation", async () => {
    const h = fixture()
    const original = jest.fn(async () => ({}))
    const refusal = new RlsMarketContextRequiredError("missing_market_context")
    refusal.message = "sensitive-acquire-denial"
    const db = { client: { acquireConnection: original } }
    const container = { resolve: (key: string) => key === "__pg_connection__" ? db : h.bus }
    const phases = h.c.wrapCallbacks({
      async f4() { db.client.acquireConnection = jest.fn(async () => { throw refusal }) },
    })
    await phases.f4(container)
    await expect(db.client.acquireConnection()).rejects.toBe(refusal)
    expect(original).not.toHaveBeenCalled()
    expect(h.c.document().acquires).toEqual([expect.objectContaining({ armed: true, result: "refused", disposition: "shared_pool_hook", error_code: "GP_RLS_MARKET_CONTEXT_REQUIRED", error_name: "RlsMarketContextRequiredError" })])
    expect(JSON.stringify(h.c.document())).not.toContain("sensitive-acquire-denial")
  })
  it("review: outcome and nonsensitive pool identity distinguish dedicated and shared acquires", async () => {
    const h = fixture()
    class Client {
      config = { connection: { application_name: "gp-auth-identity" } }
      async acquireConnection() { return {} }
      async _query(_connection: unknown, data: any) {
        if (data.code) throw Object.assign(new Error("sensitive-query-error"), { code: data.code })
        return { rows: [] }
      }
    }
    h.c.instrumentClient(Client)
    const a = new Client(), b = new Client()
    await a._query({}, { sql: "select * from auth_identity" })
    await a.acquireConnection(); await b.acquireConnection()
    await expect(a._query({}, { sql: "select * from voucher_instance", code: "42501" })).rejects.toThrow()
    await expect(a._query({}, { sql: "select * from missing_table", code: "42P01" })).rejects.toThrow()
    const doc = h.c.document()
    expect(doc.queries.map((q: any) => q.result)).toEqual(["succeeded", "refused", "error"])
    expect(doc.queries[1].error_code).toBe("42501")
    expect(doc.acquires.every((a: any) => a.result === "succeeded")).toBe(true)
    expect(doc.acquires[0].pool).toMatchObject({ source: "module_dedicated_pool", application_name: "gp-auth-identity" })
    expect(doc.acquires[0].pool.id).not.toBe(doc.acquires[1].pool.id)
    expect(JSON.stringify(doc)).not.toContain("sensitive-query-error")
  })
  it("review: shutdown has bounded grace even when child ignores SIGTERM", async () => {
    jest.useFakeTimers()
    try {
      const child = Object.assign(new EventEmitter(), { pid: 4321 })
      const send = jest.fn(() => true)
      const shutdown = ownedProcessShutdown(child, { graceMs: 50, signalGroup: send })
      shutdown.stop("deadline")
      shutdown.stop("launcher_signal")
      expect(send.mock.calls.map((a: unknown[]) => a[0])).toEqual(["SIGTERM"])
      jest.advanceTimersByTime(75)
      await expect(shutdown.done).resolves.toMatchObject({ reason: "deadline", stoppedByCollector: true, forcedKill: true })
      expect(send.mock.calls.map((a: unknown[]) => a[0])).toEqual(["SIGTERM", "SIGKILL"])
    } finally { jest.useRealTimers() }
  })
  it("review: supervisor exit still waits for descendants and collector flush", async () => {
    jest.useFakeTimers()
    try {
      const child = Object.assign(new EventEmitter(), { pid: 4321 })
      const send = jest.fn(() => false)
      const shutdown = ownedProcessShutdown(child, { graceMs: 50, signalGroup: send })
      child.emit("exit", 0, null)
      let finished = false
      void shutdown.done.then(() => { finished = true })
      await Promise.resolve(); expect(finished).toBe(false)
      jest.advanceTimersByTime(75)
      await expect(shutdown.done).resolves.toMatchObject({ reason: "child_exit", exitCode: 0, forcedKill: false })
    } finally { jest.useRealTimers() }
  })
  it("NODE_OPTIONS preload automatically captures actual Knex and later Medusa callback registration", () => {
    const root = resolve(__dirname, "../../../../../..")
    const script = resolve(root, "integration-tests/manual/story-3-3-r9-s1b.cjs")
    let preload = process.env.GP_S1B_COLLECTOR_UNDER_TEST || script
    if (process.env.GP_S1B_AUTOLOAD_MUTANT) {
      preload = join(dir, "mutant-preload.cjs")
      const source = readFileSync(script, "utf8")
      const needle = process.env.GP_S1B_AUTOLOAD_MUTANT === "no-loader"
        ? "collector.interceptLoader(exported)" : "collector.instrumentClient(exported)"
      expect(source).toContain(needle)
      writeFileSync(preload, source.replace(needle, "void 0"))
    }
    const probe = `
      const path = require("node:path")
      const knex = require("knex")({ client: "pg", connection: {}, pool: { min: 0, max: 1 } })
      const { AbstractSqlConnection } = require(require.resolve("@mikro-orm/knex", {paths:[path.dirname(require.resolve("@medusajs/utils"))]}))
      AbstractSqlConnection.prototype.patchKnexClient.call({})
      const loaderFile = path.join(path.dirname(require.resolve("@medusajs/medusa/package.json")), "dist/loaders/index.js")
      const loader = require(loaderFile)
      const fake = { query(_config, callback) { callback(null, { rows: [], rowCount: 0 }) } }
      knex.client.acquireRawConnection = async () => fake
      knex.client.destroyRawConnection = async () => {}
      knex.client.validateConnection = () => true
      const callbacks = { f2Begin() {}, f2End() {}, async f3() {}, async f4() {}, async ready() {}, f5() {} }
      loader.__gpBootPhasesCallbacks = callbacks
      const phases = loader.__gpBootPhasesCallbacks
      const container = { resolve() { return { subscribe() {}, emit() {} } } }
      ;(async () => {
        const connection = await knex.client.acquireConnection()
        await knex.client.query(connection, { sql: "select * from public.sales_channel where name = 'not-for-evidence'", bindings: [] })
        await knex.client.releaseConnection(connection)
        phases.f2Begin(container); phases.f2End(container)
        await phases.f3(container); await phases.f4(container); await phases.ready(container)
        phases.f5(container)
        await knex.destroy()
        process.stdout.write(JSON.stringify({ pid: process.pid }) + "\\n")
      })().catch(() => { process.stderr.write("GP_S1B_PRELOAD_PROBE_FAILED\\n"); process.exitCode = 1 })
    `
    const output = join(dir, "preload.json")
    const stdout = execFileSync(process.execPath, ["-e", probe], { cwd: root, encoding: "utf8", timeout: 60000,
      env: { ...process.env, NODE_OPTIONS: "--require=" + preload, GP_S1B_CHILD: "1",
        GP_S1B_CAPTURE_OUT: output, GP_S1B_MODE: "start", MEDUSA_WORKER_MODE: "server",
        GP_RLS_HOOK_RUNTIME_REGISTRY_RUN_ID: "preload-test-run", GP_S1B_LAUNCH_ID: "preload-test-launch" } })
    const pid = JSON.parse(stdout.trim().split("\n").pop()!).pid
    const doc = JSON.parse(readFileSync(output.replace(/\.json$/, "") + "." + pid + ".json", "utf8"))
    expect(doc).toMatchObject({ capture_run_id: "preload-test-run", launch_id: "preload-test-launch", pid, armed: true })
    expect(doc.queries).toHaveLength(1)
    expect(doc.queries[0]).toMatchObject({ phase: "F1", tables: ["public.sales_channel"] })
    expect(doc.acquires).toHaveLength(1)
    expect(doc.phases.filter((p: any) => p.result === "complete").map((p: any) => p.phase))
      .toEqual(["f2Begin", "f2End", "f3", "f4", "ready", "f5"])
    expect(JSON.stringify(doc)).not.toContain("not-for-evidence")
  }, 65000)
  it("launcher refuses a non-test database and the existing 9002 service before spawn", () => {
    const args = ["--mode", "start", "--out", join(dir, "capture.json")]
    expect(() => launch(args, { DATABASE_URL: "postgres://u@localhost/gp" })).toThrow("GP_S1B_TEST_DATABASE_REFUSED")
    const env = { DATABASE_URL: "postgres://u@localhost/gp_test", GP_CORE_DATABASE_URL: "postgres://u@localhost/core_test", GP_MERCUR_DATABASE_URL: "postgres://u@localhost/mercur_test" }
    expect(() => launch([...args, "--port", "9002"], env)).toThrow("GP_S1B_LIMIT_REFUSED")
  })
})
