import {
  installRlsPoolHook, writeStateChangeRefusalWithoutMarketContext,
  STATE_CHANGE_REFUSAL_SQL, STATE_CHANGE_REFUSAL_EXCEPTION,
} from "../../lib/rls-pool-hook"
import { buildStateChangeMarketRefusal } from "../../modules/voucher/state-event-producer"

const prior = process.env.GP_INSTANCE_ID
beforeEach(() => { process.env.GP_INSTANCE_ID = "gp-test" })
afterEach(() => { if (prior === undefined) delete process.env.GP_INSTANCE_ID; else process.env.GP_INSTANCE_ID = prior })

function fixture(opts: { altered?: boolean; second?: boolean; uncompiled?: boolean } = {}) {
  const queries: string[] = []; const bindings: unknown[][] = []
  const connection = { query: jest.fn(async (sql: string) => { queries.push(sql); return { rows: [], rowCount: 1 } }) }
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
  return { db, queries, bindings, logger, client }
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
