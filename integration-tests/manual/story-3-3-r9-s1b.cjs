// S-1b ADR-276: jawny preload, bez SQL, bindings i sekretow.
const fs = require('node:fs'), path = require('node:path'), Module = require('node:module')
const { spawn } = require('node:child_process')
const { randomUUID } = require('node:crypto')
const { AsyncLocalStorage } = require('node:async_hooks')
const {createHash}=require('node:crypto')
const DEFAULT_FRAGMENT = path.resolve(__dirname,'../../../../_bmad-output/releases/v1.17.0/implementation-artifacts/evidence/populacje/sm-1-powierzchnie.d/admin-core.json')
function bootPhaseTables(file=process.env.GP_S1B_ADMIN_CORE_FRAGMENT || DEFAULT_FRAGMENT) {
  const fragment=JSON.parse(fs.readFileSync(file,'utf8'))
  const tables=fragment.surfaces.find(r => r.name==='admin-core:module-loaders')?.template?.boot_phase_tables
  if (!Array.isArray(tables)) throw Error('GP_S1B_BOOT_TABLES_REQUIRED')
  return {adr:'ADR-281',...Object.fromEntries(['F1','createDefaults','F3'].map(p=>[p,[...new Set(tables.filter(t=>t.phase===p).map(t=>t.table))]]))}
}

function writeColumns(sql) {
  const text=String(sql||'').replace(/'(?:''|[^'])*'/g,'?').replace(/\/\*[\s\S]*?\*\/|--[^\n]*/g,'')
  const operation=/^\s*(insert|update|delete)\b/i.exec(text)?.[1]?.toLowerCase() || 'read'
  if(operation==='read' && /\b(?:insert\s+into|update\s+[\w".]+\s+set|delete\s+from|alter\s+table|create\s+table|drop\s+table|truncate)\b/i.test(text)) {
    return {operation:'unresolved',columns_written:[],columns_measured:false}
  }
  let columns=[], measured=true
  if(operation==='insert') {
    const m=/\binsert\s+into\s+[\w".]+\s*\(([^)]+)\)/i.exec(text)
    measured=!!m
    if(m) columns=m[1].split(',').map(s=>s.trim().replace(/"/g,''))
    for(const m of text.matchAll(/(?:\bset\s+|,\s*)("?\w+"?)\s*=/gi)) columns.push(m[1].replace(/"/g,''))
  } else if(operation==='update') {
    const assignments=/\bset\s+([\s\S]+?)(?:\bwhere\b|\breturning\b|$)/i.exec(text)?.[1]
    measured=!!assignments
    if(assignments) for(const m of assignments.matchAll(/(?:^|,)\s*("?\w+"?)\s*=/g)) columns.push(m[1].replace(/"/g,''))
    measured=measured&&columns.length>0
  }
  return {operation,columns_written:[...new Set(columns)].sort(),columns_measured:measured}
}
function nativeWriter(frames) {
  for(const frame of frames) {
    const m=/([^ ()]*\/node_modules\/(@(?:medusajs|mercurjs)\/[^/]+))\/([^ ():]+):\d+:\d+/.exec(frame)
    if(!m) continue
    try {return {package:m[2],version:JSON.parse(fs.readFileSync(path.join(m[1],'package.json'),'utf8')).version,
      file:m[3],sha256:createHash('sha256').update(fs.readFileSync(path.join(m[1],m[3]))).digest('hex')}} catch {}
  }
  return null
}
function proposeBootTables(capture, fragment=DEFAULT_FRAGMENT) {
  const template=JSON.parse(fs.readFileSync(fragment,'utf8')).surfaces.find(r=>r.name==='admin-core:module-loaders').template
  const entries=[]
  for(const q of capture.queries||[]) {
    if(q.armed || q.pool?.source==='module_dedicated_pool') continue
    for(const table of q.tables||[]) {
      const inadmissible=[]
      if(!q.writer) inadmissible.push('R-D1')
      if((template.market_content_tables||['translation']).includes(table)) inadmissible.push('R-D4')
      const admitted=(Array.isArray(template.boot_phase_tables)?template.boot_phase_tables:[]).find(e=>e.table===table.replace(/^public\./,'')&&e.phase===q.phase&&JSON.stringify(e.writer)===JSON.stringify(q.writer))
      const permitted=new Set((admitted?.market_reference_columns_written||[]).map(r=>r.column))
      if(!q.columns_measured || (q.columns_written||[]).some(c=>(template.market_reference_columns||['region_id','sales_channel_id','market_id','gp_market_id','seller_id']).includes(c)&&!permitted.has(c))) inadmissible.push('R-D5')
      if(admitted?.condition && capture[admitted.condition.module_loaded+'_module_loaded']===false) inadmissible.push('R-D6')
      if(q.operation!=='read'&&(admitted?.access==='read'||(admitted?.access==='write_on_missing'&&capture.expect_seeded===true))) inadmissible.push('R-D6')
      entries.push({table,phase:q.phase,pool:'shared',writer:q.writer,operations:[q.operation],columns_written:q.columns_written,inadmissible,requires_architect_review:['R-D2'],catalog_guard_required:'R-D3'})
    }
  }
  return {schema:'gp.s1b.boot-proposal/1',entries}
}

function targets(sql) {
  const text = String(sql || '').replace(/'(?:''|[^'])*'/g, '?').replace(/\$([a-zA-Z_][\w]*)?\$[\s\S]*?\$\1\$/g, '?').replace(/\/\*[\s\S]*?\*\/|--[^\n]*/g, '')
  const names = new Set()
  let unresolved = false
  const ident = '(?:"[a-zA-Z_][\\w]*"|[a-zA-Z_][\\w]*)(?:\\s*\\.\\s*(?:"[a-zA-Z_][\\w]*"|[a-zA-Z_][\\w]*))?'
  const re = new RegExp('\\b(?:from|join|into|update|truncate(?:\\s+table)?|alter\\s+table|drop\\s+table(?:\\s+if\\s+exists)?|create\\s+table(?:\\s+if\\s+not\\s+exists)?)\\s+(?:only\\s+)?(' + ident + ')', 'gi')
  for (const m of text.matchAll(re)) {
    // ON CONFLICT DO UPDATE SET nie wskazuje nowej relacji.
    if (/^update\s+set$/i.test(m[0])) continue
    names.add(m[1].replace(/"|\s/g, ''))
    if (/^(from|join)\b/i.test(m[0]) && text.slice(m.index+m[0].length).trimStart().startsWith('(')) unresolved = true
  }
  // Obejmuje stala liste FROM a,b i DROP TABLE a,b. Zlozone cele pozostaja unresolved.
  const lists = /\b(?:from|drop\s+table(?:\s+if\s+exists)?)\s+([^;]+?)(?=\b(?:where|group|order|limit|having|returning|union|cascade|restrict)\b|;|$)/gi
  for (const m of text.matchAll(lists)) {
    if (!m[1].includes(',')) continue
    for (const part of m[1].split(',')) {
      const target = new RegExp('^\\s*(' + ident + ')(?=\\s|$)').exec(part)
      if (target) names.add(target[1].replace(/"|\s/g, ''))
      else unresolved = true
    }
  }
  const operation = /\b(from|join|into|update|truncate|alter|create|drop)\b/i.test(text)
  return {tables:[...names].sort(),target_resolution:unresolved || (operation && !names.size) ? 'unresolved' : names.size ? 'relations':'tableless'}
}

function createCollector({ output, runId, mode, workerMode, launchId, runtimePath, fragmentPath, hookState, deliveryProbe=process.env.GP_S1B_DELIVERY_PROBE, pid = process.pid }) {
  const bootTables=bootPhaseTables(fragmentPath)
  const writers=new AsyncLocalStorage(), wrappedNative=new WeakSet()
  let phase = 'F1', armed = false, completed = false
  let hookApi, sharedDb, translation_module_loaded, rbac_module_loaded
  const hookArmed=()=>hookState ? hookState() : hookApi&&sharedDb ? hookApi.isRlsPoolHookInstalled(sharedDb) : armed
  const queries = [], phases = [], acquires = [], events = [], clients = new WeakSet(), buses = new WeakSet(), runtimeClients = new WeakSet(), poolIds = new WeakMap()
  let nextPoolId = 1
  const connections = new WeakMap(), pgClients = new WeakSet(), inKnex = new WeakSet(), acquiring = new AsyncLocalStorage()
  const stack = () => {
    const limit=Error.stackTraceLimit, prepare=Error.prepareStackTrace
    Error.stackTraceLimit=100;Error.prepareStackTrace=undefined
    try {return (new Error().stack || '').split('\n').slice(2).map(s => s.replace(/(?:postgres(?:ql)?|https?):\/\/\S+/g,'<redacted>'))}
    finally {Error.stackTraceLimit=limit;Error.prepareStackTrace=prepare}
  }
  const hookException=frames=>frames.some(f=>f.includes('readSalesChannelMarketMapWithoutMarketContext'))?'sales_channel_market_map':null
  const symbol = value => typeof value === 'string' && /^[a-zA-Z_][a-zA-Z0-9_.:-]*$/.test(value) ? value : '<unresolved>'
  const mark = (name,result) => phases.push({ phase:name,result,sequence:phases.length })
  function document() {
    const before=queries.filter(q => !q.armed && q.pool.source!=='module_dedicated_pool')
    const outside = [...new Set(before.flatMap(q => q.tables.filter(t => !(bootTables[q.phase]||[]).includes(t.replace(/^public\./,'')))))].sort()
    const missing = []
    if(before.some(q=>q.tables.length&&!q.writer)) missing.push('writer_unresolved')
    if(before.some(q=>!q.columns_measured)) missing.push('columns_unmeasured')
    if (!completed) missing.push('F5_not_completed')
    if (!armed) missing.push('F4_not_confirmed')
    if (!queries.length) missing.push('no_knex_queries_observed')
    if (queries.some(q => !q.armed && q.target_resolution === 'unresolved')) missing.push('unresolved_query_targets')
    if (outside.length) missing.push('pre_F4_relations_require_ADR_disposition')
    if (acquires.some(a => ['F1','F2','createDefaults','F3','F4'].includes(a.phase) && a.result==='succeeded' && !a.query_count)) missing.push('acquire_without_observed_query')
    const defaults=events.filter(e => e.operation==='emit' && e.phase==='createDefaults')
    if (defaults.some(e => !Number.isInteger(e.recipients) || !Number.isInteger(e.wildcard_recipients) ||
      ((e.recipients+e.wildcard_recipients>0) !== events.some(q => q.operation==='enqueue' && q.event===e.event && q.phase==='createDefaults')))) missing.push('recipient_enqueue_mismatch')
    if(acquires.some(a=>a.armed && a.result==='succeeded' && a.pool.source!=='module_dedicated_pool' && !a.hook_state)) missing.push('post_F4_acquire_dispositions_require_review')
    return { schema:'gp.s1b.capture/1',expect_seeded:process.env.GP_R12_EXPECT_SEEDED==='1',translation_module_loaded,rbac_module_loaded,probe_run:!!deliveryProbe,status:completed && armed && !['writer_unresolved','columns_unmeasured','acquire_without_observed_query','unresolved_query_targets','recipient_enqueue_mismatch'].some(r => missing.includes(r)) ? 'PARTIAL':'NEEDS-LIVE-RUN',capture_run_id:runId,launch_id:launchId,runtime_registry_path:runtimePath,pid,mode,worker_mode:workerMode,armed,phases,queries,acquires,events,pre_F4_relations_outside_closed_list:outside,not_measured:missing }
  }
  function flush() {
    if (!output) return
    fs.mkdirSync(path.dirname(output),{recursive:true})
    const temp = output + '.' + pid + '.tmp'
    fs.writeFileSync(temp,JSON.stringify(document(),null,2)+'\n')
    fs.renameSync(temp,output)
  }
  function safeFlush() { try { flush() } catch { /* Evidence unavailable, product semantics unchanged. */ } }
  function poolInfo(client) {
    let pool = poolIds.get(client)
    if (!pool) {
      const application = client?.connectionSettings?.application_name || client?.config?.connection?.application_name
      const known = ['gp-auth-identity','gp-workflow-engine'].includes(application) ? application : 'unlabelled'
      pool = {id:nextPoolId++,source:known==='unlabelled'?'unclassified_pool':'module_dedicated_pool',application_name:known}
      poolIds.set(client,pool)
    }
    return pool
  }
  function observe(row,invoke) {
    const success = value => {row.result='succeeded';safeFlush();return value}
    const failure = error => {
      const rawCode=error?.code ?? error?.error_code
      const code = typeof rawCode==='string' && /^[a-zA-Z0-9_]{2,64}$/.test(rawCode) ? rawCode : '<unresolved>'
      row.result=/^(?:GP_|RLS_|rls_|operator_|auth_)/.test(code)||['42501','28000','28P01'].includes(code)?'refused':'error'
      row.error_code=code
      const name=error?.name
      row.error_name=['RlsMarketContextRequiredError','RlsObservationModeRefusedError','OperatorContextDeniedError','KnexTimeoutError'].includes(name)?name:'UnclassifiedError'
      if (row.error_name==='RlsMarketContextRequiredError'||row.error_name==='OperatorContextDeniedError'||row.error_name==='RlsObservationModeRefusedError') row.result='refused'
      safeFlush();throw error
    }
    try {
      const result=invoke()
      return result&&typeof result.then==='function'?result.then(success,failure):success(result)
    } catch(error) {return failure(error)}
  }
  function instrumentClient(Client) {
    if (!Client?.prototype || clients.has(Client.prototype)) return
    clients.add(Client.prototype)
    const query = Client.prototype._query, acquire = Client.prototype.acquireConnection
    if (typeof query === 'function') Client.prototype._query = function(connection,data,...rest) {
      const row=recordQuery(connection,typeof data==='string'?data:data?.sql)
      inKnex.add(connection)
      try { return observe(row,() => query.call(this,connection,data,...rest)) }
      finally {inKnex.delete(connection)}
    }
    if (Object.hasOwn(Client.prototype,'acquireConnection') && typeof acquire === 'function') Client.prototype.acquireConnection = function(...args) {
      if (runtimeClients.has(this)) return acquire.apply(this,args)
      const row={phase,armed:hookArmed(),hook_state:hookApi?.currentRlsHookState(),hook_exception:hookException(stack()),stack:stack(),pool:poolInfo(this),result:'attempt',disposition:armed?'dedicated_or_other_pool_to_review':'boot_phase_to_review'}
      acquires.push(row);safeFlush()
      return observe(row,() => acquiring.run(row,async () => {
        const connection=await acquire.apply(this,args)
        connections.set(connection,{pool:row.pool,acquire:row})
        return connection
      }))
    }
  }
  function instrumentRuntimeAcquire(container) {
    let client
    try {client=container.resolve('__pg_connection__')?.client} catch {return}
    if (!client || typeof client.acquireConnection!=='function' || runtimeClients.has(client)) return
    const acquire=client.acquireConnection
    poolInfo(client).source='shared_pg_connection'
    runtimeClients.add(client)
    client.acquireConnection=function(...args) {
      const row={phase,armed:hookArmed(),hook_state:hookApi?.currentRlsHookState(),hook_exception:hookException(stack()),stack:stack(),pool:poolInfo(this),result:'attempt',disposition:'shared_pool_hook'}
      acquires.push(row);safeFlush()
      return observe(row,() => acquiring.run(row,async () => {
        const connection=await acquire.apply(this,args)
        connections.set(connection,{pool:row.pool,acquire:row})
        return connection
      }))
    }
  }
  function recordQuery(connection,sql) {
    const active=acquiring.getStore(), info=connections.get(connection)
    const acquire=active || info?.acquire
    if (acquire) acquire.query_count=(acquire.query_count||0)+1
    const control=/^\s*(?:set\s+(?:local\s+)?(?:role|session)|reset\b|select\s+(?:pg_catalog\.)?set_config\s*\()/i.test(String(sql))
    const frames=stack()
    const row={phase,armed:acquire?.armed??hookArmed(),hook_state:acquire?.hook_state??hookApi?.currentRlsHookState(),hook_exception:acquire?.hook_exception??hookException(frames),kind:control?'hook_control':'query',...(control?{tables:[],target_resolution:'tableless'}:targets(sql)),...writeColumns(sql),writer:nativeWriter(writers.getStore()||frames),stack:frames,pool:active?.pool||info?.pool||{source:'pg_direct'},result:'attempt'}
    queries.push(row);safeFlush();return row
  }
  function instrumentPg(Client) {
    if (!Client?.prototype || pgClients.has(Client.prototype)) return
    pgClients.add(Client.prototype)
    const query=Client.prototype.query
    Client.prototype.query=function(data,...rest) {
      if (inKnex.has(this)) return query.call(this,data,...rest)
      const row=recordQuery(this,typeof data==='string'?data:data?.text)
      return observe(row,() => query.call(this,data,...rest))
    }
  }
  function instrumentBus(container) {
    let bus
    try { bus = container.resolve('event_bus') } catch { return }
    if (!bus || buses.has(bus)) return
    buses.add(bus)
    if (typeof bus.queue_?.addBulk==='function') {
      const addBulk=bus.queue_.addBulk
      bus.queue_.addBulk=function(jobs,...rest) {
        for (const job of jobs) events.push({operation:'enqueue',event:symbol(job.name),phase,pid,workerMode,armed})
        safeFlush();return addBulk.call(this,jobs,...rest)
      }
    }
    const emit = bus.emit, subscribe = bus.subscribe
    if (typeof emit === 'function') bus.emit = function(input,...rest) {
      for (const e of Array.isArray(input) ? input:[input]) {
        const event=symbol(typeof e === 'string' ? e:e?.name)
        events.push({operation:'emit',event,phase,recipients:bus.eventToSubscribersMap?.get(event)?.length ?? null,
          wildcard_recipients:bus.eventToSubscribersMap?.get('*')?.length ?? (bus.eventToSubscribersMap?0:null),pid,workerMode,armed})
        if (bus.eventToSubscribersMap && events.at(-1).recipients===null) events.at(-1).recipients=0
      }
      safeFlush()
      return emit.call(this,input,...rest)
    }
    if (typeof subscribe === 'function') bus.subscribe = function(event,handler,context,...rest) {
      if (typeof handler !== 'function') return subscribe.call(this,event,handler,context,...rest)
      const wrapped = function(...args) {
        events.push({operation:'deliver',event:symbol(event),subscriber:symbol(context?.subscriberId),phase,pid,workerMode,armed});safeFlush()
        return handler.apply(this,args)
      }
      return subscribe.call(this,event,wrapped,context,...rest)
    }
  }
  function wrapCallbacks(callbacks) {
    if (!callbacks || callbacks.__gpS1bWrapped) return callbacks
    const wrapped = Object.create(callbacks)
    Object.defineProperty(wrapped,'__gpS1bWrapped',{value:true})
    for (const name of ['f2Begin','f2End','f2Abort','f3','f4','ready','f5']) {
      if (typeof callbacks[name] !== 'function') continue
      wrapped[name] = function(...args) {
        if (name === 'f2Begin') {
          armed=false; completed=false; phase='F2'; instrumentBus(args[0])
          for(const key of ['translation','rbac']) {
            let loaded=false
            try {loaded=!!args[0].resolve(key,{allowUnregistered:true})} catch {}
            if(key==='translation') translation_module_loaded=loaded;else rbac_module_loaded=loaded
          }
        }
        if(name==='f4') {try {sharedDb=args[0].resolve('__pg_connection__')} catch {}}
        if (['f3','f4','f5'].includes(name)) phase=name.toUpperCase()
        mark(name,'begin')
        const success = value => {
          // F2 najpierw instaluje filtr; sonda przechodzi ten sam subscribe.
          if (name === 'f2Begin' && deliveryProbe) args[0].resolve('event_bus').subscribe(deliveryProbe,async () => {},{subscriberId:'gp-s1b-delivery-probe'})
          if (name === 'f2End') phase='createDefaults'
          if (name === 'f4') {armed=true;instrumentRuntimeAcquire(args[0])}
          if (name === 'f5') completed=true
          mark(name,'complete'); safeFlush(); return value
        }
        const failure = error => { mark(name,'failed'); safeFlush(); throw error }
        try {
          const result = callbacks[name].apply(callbacks,args)
          return result && typeof result.then === 'function' ? result.then(success,failure):success(result)
        } catch (error) { return failure(error) }
      }
    }
    return wrapped
  }

  function instrumentNative(exported,filename) {
    if (!filename.includes('/node_modules/@medusajs/') && !filename.includes('/node_modules/@mercurjs/')) return exported
    // Preserve the actual native caller across Promise/transaction boundaries.
    // These are stack frames captured at invocation/step registration, not a table->writer map.
    if (/[/\\]@(?:medusajs|mercurjs)[/\\][^/\\]+[/\\]dist[/\\]loaders[/\\]/.test(filename) &&
        typeof exported?.default==='function' && !wrappedNative.has(exported.default)) {
      const original=exported.default
      const wrapped=function(...args) {return writers.run(['at native ('+filename+':1:1)',...stack()],()=>original.apply(this,args))}
      wrappedNative.add(wrapped);exported.default=wrapped
    }
    const prototype=exported?.default?.prototype
    if(typeof prototype?.__gpBootSync==='function' && !wrappedNative.has(prototype.__gpBootSync)) {
      const original=prototype.__gpBootSync
      const wrapped=function(...args) {return writers.run(['at native ('+filename+':1:1)',...stack()],()=>original.apply(this,args))}
      wrappedNative.add(wrapped);prototype.__gpBootSync=wrapped
    }
    if(typeof exported?.createStep==='function' && /workflows-sdk/.test(filename)) {
      const createStep=exported.createStep
      return {...exported,createStep(...args) {
        const frames=stack()
        if(typeof args[1]==='function') {
          const fn=args[1]
          args[1]=function(...input) {return writers.run(frames,()=>fn.apply(this,input))}
        }
        return createStep.apply(this,args)
      }}
    }
    return exported
  }
  function interceptLoader(exported) {
    if (Object.getOwnPropertyDescriptor(exported,'__gpBootPhasesCallbacks')?.get?.__gpS1bGetter) return
    let callbacks = wrapCallbacks(exported.__gpBootPhasesCallbacks)
    const get = () => callbacks
    Object.defineProperty(get,'__gpS1bGetter',{value:true})
    Object.defineProperty(exported,'__gpBootPhasesCallbacks',{configurable:true,enumerable:true,get,set:value => {callbacks=wrapCallbacks(value)}})
  }
  function instrumentHook(api) {
    hookApi=api
    return {...api,installRlsPoolHook(...args) {
      const result=api.installRlsPoolHook(...args)
      sharedDb=args[0];instrumentRuntimeAcquire({resolve:()=>sharedDb})
      return result
    }}
  }
  return {document,flush,instrumentClient,instrumentPg,wrapCallbacks,interceptLoader,setHookApi:api=>{hookApi=api},instrumentHook,instrumentNative,instrumentBus}
}
function installPreload(env=process.env) {
  if (!env.GP_S1B_CAPTURE_OUT || !env.GP_RLS_HOOK_RUNTIME_REGISTRY_RUN_ID) throw new Error('GP_S1B_CAPTURE_CONFIG_REQUIRED')
  const base=env.GP_S1B_CAPTURE_OUT.replace(/\.json$/,'')
  const output=base+'.'+process.pid+'.json', runtimePath=base+'-runtime.'+process.pid+'.json'
  env.GP_RLS_HOOK_RUNTIME_REGISTRY_OUT=runtimePath
  const collector=createCollector({output,runId:env.GP_RLS_HOOK_RUNTIME_REGISTRY_RUN_ID,mode:env.GP_S1B_MODE,workerMode:env.MEDUSA_WORKER_MODE,launchId:env.GP_S1B_LAUNCH_ID,runtimePath})
  global.__gpS1bInstrumentBus=collector.instrumentBus
  const load=Module._load
  Module._load=function(request,parent,isMain) {
    const exported=load.apply(this,arguments)
    let filename=''
    try {filename=Module._resolveFilename(request,parent)} catch {return exported}
    if (/[\\/]knex[\\/]lib[\\/]client\.js$/.test(filename)) collector.instrumentClient(exported)
    if (/[\\/]knex[\\/]lib[\\/]dialects[\\/]postgres[\\/]index\.js$/.test(filename)) collector.instrumentClient(exported)
    if (/[\\/]pg[\\/]lib[\\/]client\.js$/.test(filename)) collector.instrumentPg(exported)
    if (/[\\/]@medusajs[\\/]medusa[\\/]dist[\\/]loaders[\\/]index\.js$/.test(filename)) collector.interceptLoader(exported)
    if (/[/\\]rls-pool-hook\.(?:js|ts)$/.test(filename) && typeof exported.isRlsPoolHookInstalled==='function') return collector.instrumentHook(exported)
    return collector.instrumentNative(exported,filename)
  }
  process.on('exit',() => {try {collector.flush()} catch {}})
  collector.flush()
  return collector
}
function summarizeCaptures(captures,{launchId,runId,exitCode,signal,stoppedByCollector,forcedKill=false}) {
  const sequence=['f2Begin','f2End','f3','f4','ready','f5']
  const validExit=!forcedKill && (exitCode===0 || (stoppedByCollector===true && signal==='SIGTERM'))
  const current=captures.filter(d => d.launch_id===launchId && d.capture_run_id===runId && Number.isInteger(d.pid) && d.pid>0)
  const complete=validExit && current.some(doc => {
    if (!doc.armed || !Array.isArray(doc.phases) || doc.phases.some(p => p.result==='failed')) return false
    let index=-1
    return sequence.every(name => {
      const next=doc.phases.findIndex((p,i) => i>index && p.phase===name && p.result==='complete')
      if (next<0) return false
      index=next;return true
    })
  })
  return {complete,captures:current,status:complete?'PARTIAL':'NEEDS-LIVE-RUN'}
}
function ownedProcessShutdown(child,{graceMs=5000,signalGroup}={}) {
  if (!Number.isInteger(child.pid)||child.pid<=0) throw new Error('GP_S1B_CHILD_PID_REQUIRED')
  const send=signalGroup || (signal => {
    try {process.kill(-child.pid,0);process.kill(-child.pid,signal);return true} catch {return false}
  })
  let stopping=false,reason,exitCode=null,exitSignal=null,forcedKill=false,resolveDone
  const done=new Promise(resolve => {resolveDone=resolve})
  const stop = why => {
    if (stopping) return
    stopping=true;reason=why;send('SIGTERM')
    setTimeout(() => {
      forcedKill=send('SIGKILL')
      setTimeout(() => resolveDone({exitCode,signal:exitSignal,stoppedByCollector:['deadline','measurement_complete'].includes(reason),reason,forcedKill}),25)
    },graceMs)
  }
  child.once('exit',(code,signal) => {exitCode=code;exitSignal=signal;stop('child_exit')})
  child.once('error',() => {exitCode=1;stop('spawn_error')})
  return {stop,done}
}
function launch(argv,env=process.env) {
  const opts={}
  for (let i=0;i<argv.length;i+=2) {
    if (!['--mode','--worker-mode','--out','--port','--duration-ms'].includes(argv[i]) || !argv[i+1]) throw new Error('GP_S1B_ARGUMENT_REFUSED')
    opts[argv[i].slice(2)]=argv[i+1]
  }
  const mode=opts.mode, worker=opts['worker-mode'] || (mode==='worker' ? 'worker':'shared')
  if (!['start','develop','worker','exec'].includes(mode) || !['shared','server','worker'].includes(worker)) throw new Error('GP_S1B_MODE_REFUSED')
  if (mode==='exec' && worker!=='server') throw new Error('GP_S1B_EXEC_REQUIRES_SERVER')
  if (!require('../test-db-guard').evaluateTestDatabaseUrls(env).allowed) throw new Error('GP_S1B_TEST_DATABASE_REFUSED')
  const port=Number(opts.port||'19033'), duration=Number(opts['duration-ms']||'60000')
  const graceMs=Number(env.GP_S1B_SHUTDOWN_GRACE_MS||'5000')
  if(!Number.isInteger(graceMs)||graceMs<1000||graceMs>60000) throw new Error('GP_S1B_LIMIT_REFUSED')
  if (!Number.isInteger(port)||port<1024||port>65535||port===9002||!Number.isInteger(duration)||duration<1000||duration>600000) throw new Error('GP_S1B_LIMIT_REFUSED')
  if (!opts.out || !env.GP_RLS_HOOK_RUNTIME_REGISTRY_RUN_ID) throw new Error('GP_S1B_CAPTURE_CONFIG_REQUIRED')
  const output=path.resolve(opts.out), runtime=output.replace(/\.json$/,'')+'-runtime.json'
  if (!output.endsWith('.json')) throw new Error('GP_S1B_JSON_OUTPUT_REQUIRED')
  fs.rmSync(output,{force:true}); fs.rmSync(runtime,{force:true})
  const args=[require.resolve('@medusajs/cli/cli.js'),mode==='worker' ? 'start':mode]
  if (mode==='exec') args.push(path.resolve(__dirname,'story-3-3-r9-s1b-exec.ts'))
  else args.push('--port',String(port))
  const launchId=randomUUID()
  const child=spawn(process.execPath,args,{cwd:process.cwd(),stdio:'inherit',detached:true,env:{...env,MEDUSA_WORKER_MODE:worker,GP_S1B_CHILD:'1',GP_S1B_LAUNCH_ID:launchId,GP_S1B_MODE:mode,GP_S1B_CAPTURE_OUT:output,GP_RLS_HOOK_RUNTIME_REGISTRY_OUT:runtime,NODE_OPTIONS:(env.NODE_OPTIONS||'')+' --require='+__filename}})
  // Wlasna grupa: ograniczony SIGTERM -> SIGKILL; nigdy cudzy PID albo port.
  if (!child.pid) {child.once('error',() => {process.exitCode=1});return child}
  const shutdown=ownedProcessShutdown(child,{graceMs})
  const timer=setTimeout(() => shutdown.stop('deadline'),duration)
  let completeAt
  const settle=env.GP_S1B_STOP_AFTER_F5==='1'?setInterval(()=>{
    try {
      const prefix=path.basename(output).replace(/\.json$/,'')+'.'
      const docs=fs.readdirSync(path.dirname(output)).filter(n=>n.startsWith(prefix)&&/\.\d+\.json$/.test(n))
        .map(n=>JSON.parse(fs.readFileSync(path.join(path.dirname(output),n),'utf8')))
      const ready=docs.some(d=>d.launch_id===launchId&&d.armed&&d.phases?.some(p=>p.phase==='f5'&&p.result==='complete')&&
        (!env.GP_S1B_DELIVERY_PROBE || env.GP_S1B_ALLOW_ZERO_PROBE==='1' || d.events?.some(e=>
          e.event===env.GP_S1B_DELIVERY_PROBE && (worker==='server'?e.operation==='enqueue':e.operation==='deliver'&&e.armed))))
      if(ready) {completeAt??=Date.now();if(Date.now()-completeAt>10000) shutdown.stop('measurement_complete')}
    } catch {}
  },1000):null
  const interrupted=() => shutdown.stop('launcher_signal')
  process.once('SIGINT',interrupted);process.once('SIGTERM',interrupted)
  shutdown.done.then(({exitCode:code,signal,stoppedByCollector,reason,forcedKill}) => {
    clearTimeout(timer);if(settle) clearInterval(settle)
    process.removeListener('SIGINT',interrupted);process.removeListener('SIGTERM',interrupted)
    const prefix=path.basename(output).replace(/\.json$/,'')+'.'
    const captures=[]
    try {
      for (const name of fs.readdirSync(path.dirname(output))) {
        if (!name.startsWith(prefix)||!name.endsWith('.json')) continue
        const file=path.join(path.dirname(output),name)
        const doc=JSON.parse(fs.readFileSync(file,'utf8'))
        if (doc.launch_id===launchId && doc.capture_run_id===env.GP_RLS_HOOK_RUNTIME_REGISTRY_RUN_ID) captures.push({file,...doc})
      }
    } catch {process.exitCode=1;return}
    const result=summarizeCaptures(captures,{launchId,runId:env.GP_RLS_HOOK_RUNTIME_REGISTRY_RUN_ID,exitCode:reason==='launcher_signal'?1:code,signal,stoppedByCollector,forcedKill})
    const complete=result.complete
    const summary={schema:'gp.s1b.launch/1',status:complete?'PARTIAL':'NEEDS-LIVE-RUN',capture_run_id:env.GP_RLS_HOOK_RUNTIME_REGISTRY_RUN_ID,launch_id:launchId,mode,worker_mode:worker,child_exit_code:code,child_exit_signal:signal,stopped_by_collector:stoppedByCollector,shutdown_reason:reason,forced_kill:forcedKill,captures:result.captures.map(d => ({file:d.file,pid:d.pid,status:d.status,runtime_registry_path:d.runtime_registry_path}))}
    fs.mkdirSync(path.dirname(output),{recursive:true});fs.writeFileSync(output,JSON.stringify(summary,null,2)+'\n')
    process.stdout.write(JSON.stringify(summary)+'\n')
    process.exitCode=complete?3:1
  }).catch(() => {process.exitCode=1})
  return child
}
module.exports={targets,writeColumns,nativeWriter,proposeBootTables,bootPhaseTables,createCollector,installPreload,launch,summarizeCaptures,ownedProcessShutdown}
if (process.env.GP_S1B_CHILD==='1') installPreload()
else if (require.main===module) {
  try {
    if(process.argv[2]==='--propose-boot-tables' && process.argv.length===4) process.stdout.write(JSON.stringify(proposeBootTables(JSON.parse(fs.readFileSync(process.argv[3],'utf8'))),null,2)+'\n')
    else launch(process.argv.slice(2))
  } catch {process.stderr.write('GP_S1B_LAUNCH_REFUSED\n');process.exitCode=1}
}
