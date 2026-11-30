import {
  installRlsPoolHook, writeStateChangeRefusalWithoutMarketContext,
  STATE_CHANGE_REFUSAL_SQL, STATE_CHANGE_REFUSAL_EXCEPTION,
} from "../../lib/rls-pool-hook"
import { buildStateChangeMarketRefusal } from "../../modules/voucher/state-event-producer"
import { ContainerRegistrationKeys } from "@medusajs/framework/utils"
import { createStripePaymentAuditWorkflowFromScope } from "../../workflows/payment/stripe-payment-audit"
import { getRingBuffer, _resetRingBuffer } from "../../lib/alert-emit"

const prior = process.env.GP_INSTANCE_ID
beforeEach(() => { process.env.GP_INSTANCE_ID = "gp-test" })
afterEach(() => { if (prior === undefined) delete process.env.GP_INSTANCE_ID; else process.env.GP_INSTANCE_ID = prior })

function fixture(opts: { altered?: boolean; second?: boolean; uncompiled?: boolean; deduplicate?: boolean } = {}) {
  const queries: string[] = []; const bindings: unknown[][] = []
  const records = new Map<string, unknown>()
  const connection = { query: jest.fn(async (sql: string) => {
    queries.push(sql)
    if (opts.deduplicate && sql.includes("INSERT INTO instance_state_event_record")) {
      const values = bindings[bindings.length - 1]
      const id = String(values[1])
      if (records.has(id)) return { rows: [], rowCount: 0 }
      expect(getRingBuffer().filter(a => a.code === "GP_STATE_CHANGE_MARKET_REQUIRED")).toEqual([])
      records.set(id, JSON.parse(String(values[5])))
    }
    return { rows: [], rowCount: 1 }
  }) }
  const client = {
    acquireConnection: async () => connection,
    releaseConnection: jest.fn(async (_connection?: unknown) => undefined),
    destroyRawConnection: jest.fn(async () => undefined),
  }
  const logger = { info: jest.fn(), error: jest.fn() }
  installRlsPoolHook({ client }, logger)
  let n = 0
  const compiled = STATE_CHANGE_REFUSAL_SQL.replace(/\?/g, () => `$${++n}`)
  const db = { raw(sql: string, values: unknown[]) {
    expect(sql).toBe(STATE_CHANGE_REFUSAL_SQL)
    bindings.push(values)
    const run = async () => {
      const c = await client.acquireConnection()
      try {
        const result = await c.query(opts.altered ? "SELECT * FROM entitlement_instance" : compiled)
        if (opts.second) await c.query(compiled)
        return result
      } finally { await client.releaseConnection(c) }
    }
    let p: Promise<{ rows: never[]; rowCount: number }> | undefined
    return { then: (a: unknown, b: unknown) => (p ??= run()).then(a as never, b as never),
      ...(opts.uncompiled ? {} : { toSQL: () => ({ toNative: () => ({ sql: compiled }) }) }) }
  } }
  return { db, queries, bindings, logger, client, records }
}

function refusal() {
  return buildStateChangeMarketRefusal("entitlement_genesis_active", "order-one", "stripe:evt-one", new Date("2026-11-30"),
    { order_id: "order-one", amount_minor: 1234 }).record
}

it("ADR-278 fixed refusal SQL uses one named grant, runtime instance and parameterised payload", async () => {
  const h = fixture()
  expect(await writeStateChangeRefusalWithoutMarketContext(h.db as never, refusal())).toBe(true)
  expect(h.queries.filter(q => q.includes("INSERT INTO instance_state_event_record"))).toHaveLength(1)
  expect(h.queries).not.toContain("BEGIN")
  expect(h.bindings[0][0]).toBe("gp-test")
  expect(JSON.parse(String(h.bindings[0][5]))).toMatchObject({ scope: { instance_id: "gp-test", market_id: null },
    payload: { order_id: "order-one", amount_minor: 1234, error_code: "GP_STATE_CHANGE_MARKET_REQUIRED" } })
  expect(h.logger.info).toHaveBeenCalledWith(expect.stringContaining(STATE_CHANGE_REFUSAL_EXCEPTION), expect.anything())
  await expect(h.client.acquireConnection()).rejects.toMatchObject({ error_code: "GP_RLS_MARKET_CONTEXT_REQUIRED" })
})

it.each([{ altered: true }, { second: true }, { uncompiled: true }])("ADR-278 mutation of fixed SQL/grant is denied: %j", async opts => {
  const h = fixture(opts)
  await expect(writeStateChangeRefusalWithoutMarketContext(h.db as never, refusal())).rejects.toMatchObject({ error_code: "GP_RLS_MARKET_CONTEXT_REQUIRED" })
})

it("ADR-278 refuses foreign runtime instance, audit event and successful business event before raw()", async () => {
  const h = fixture()
  for (const record of [
    { ...refusal(), scope: { instance_id: "other", market_id: null as null } },
    { ...refusal(), event_type: "payment_audit.captured" },
    { ...refusal(), event_type: "gp.entitlements.entitlement_lost_code_reissued.v1" },
  ]) await expect(writeStateChangeRefusalWithoutMarketContext(h.db as never, record)).rejects.toThrow()
  expect(h.bindings).toHaveLength(0)
})

it("merge: Stripe factory with hooked Knex persists marketless refusal before alarm and deduplicates replay", async () => {
  _resetRingBuffer()
  const h = fixture({ deduplicate: true })
  const eventBus = { emit: jest.fn() }
  const workflow = createStripePaymentAuditWorkflowFromScope({ resolve(key) {
    if (key === ContainerRegistrationKeys.PG_CONNECTION) return h.db
    if (key === "event_bus") return eventBus
    if (key === "logger") return h.logger
    throw new Error("unexpected resolve: " + key)
  } })
  const payload = { event_id: "evt-merge", request_id: "req-merge", payment_intent_id: "pi-merge",
    order_id: "order-merge", market_id: null, payment_method_type: "card", processing_country: "PL",
    amount_minor: 1234, currency: "PLN" }
  const first = await workflow.process("payment.captured", payload)
  expect(first).toMatchObject({ deduplicated: false,
    envelope: { entitlement_issue_failed_reason: "GP_STATE_CHANGE_MARKET_REQUIRED" } })
  expect([...h.records.values()]).toEqual([expect.objectContaining({
    event_type: "entitlement_genesis_active_refused_without_market",
    scope: { instance_id: "gp-test", market_id: null },
    payload: expect.objectContaining({ order_id: "order-merge", amount_minor: 1234 }),
  })])
  const alarms = getRingBuffer().filter(a => a.code === "GP_STATE_CHANGE_MARKET_REQUIRED")
  expect(alarms).toHaveLength(1)
  expect(await workflow.process("payment.captured", payload)).toMatchObject({ deduplicated: true })
  expect(h.records.size).toBe(1)
  expect(getRingBuffer().filter(a => a.code === "GP_STATE_CHANGE_MARKET_REQUIRED")).toEqual(alarms)
  expect(h.queries.filter(q => q.includes("INSERT INTO instance_state_event_record"))).toHaveLength(2)
  expect(h.queries.some(q => /INSERT INTO (entitlement_instance|voucher|domain_event_outbox)/.test(q))).toBe(false)
  expect(eventBus.emit).not.toHaveBeenCalled()
  await expect(h.client.acquireConnection()).rejects.toMatchObject({ error_code: "GP_RLS_MARKET_CONTEXT_REQUIRED" })
})
