/**
 * Story 4.3 R-11: real factory → PostgresExpireEntitlementStore → PG_CONNECTION
 * with installed RLS hook, entered through runInSystemMarketContext. The test owns
 * a schema in a *_test database; admin fixtures never use the hooked runtime pool.
 */
import { afterAll, beforeAll, describe, expect, it, jest } from "@jest/globals"
import knexFactory, { type Knex } from "knex"
import { Client } from "pg"
import { getRingBuffer, _resetRingBuffer } from "../../lib/alert-emit"

import { Migration1779022000000 } from "../../modules/voucher/migrations/1779022000000_create_domain_event_outbox"
import { Migration1779026000000 } from "../../modules/voucher/migrations/1779026000000_operator_instance_scope"
import { Migration1779024000000 } from "../../modules/voucher/migrations/1779024000000_complete_state_event_outbox"
import { createStripePaymentAuditWorkflowFromScope, StripePaymentAuditWorkflow } from "../../workflows/payment/stripe-payment-audit"
import { createExpireEntitlementOperationFromScope } from "../../modules/voucher/workflows/expire-entitlement"
import { appendInstanceScopedRecordOnClient } from "../../modules/voucher/state-event-producer"
import { appendOutboxEvent, relayOutboxForMarket, outboxIdOf, type EnvelopeV1, type OutboxKnexLike } from "../../modules/voucher/domain-event-outbox"
import { createRlsConnectionSource } from "../../lib/rls-connection-source"
import { installRlsPoolHook, runInOperatorContext, RlsMarketContextRequiredError } from "../../lib/rls-pool-hook"
import { runInSystemMarketContext } from "../../lib/system-market-context"
import { operatorAuthMiddleware, type OperatorAuthContext } from "../../middlewares/with-operator-auth"

const enabled = process.env.GP_RUN_MIGRATION_INTEGRATION === "1" && !!process.env.DATABASE_URL
const RUN = `s43_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 6)}`
const INSTANCE = "gp-test"
const MARKET = "bonbeauty"
const describeOrSkip = enabled ? describe : describe.skip

describeOrSkip("Story 4.3 — real producer under RLS and instance records (PostgreSQL)", () => {
  let admin: Knex
  let runtime: Knex
  let envInstance: string | undefined
  const emitted = jest.fn(async () => undefined)
  const logger = { info() {}, warn() {}, error() {}, debug() {} }
  const scope = { resolve(key: string): unknown {
    if (key === "__pg_connection__") return runtime
    if (key === "event_bus") return { emit: emitted }
    throw new Error(`unexpected resolve(${key})`)
  } }
  const inMarket = <T>(work: () => Promise<T>) => runInSystemMarketContext({
    markets: [MARKET], instanceId: INSTANCE, origin: { surface: "job", name: "story-4-3-state-events" },
  }, work)

  async function seed(id: string) {
    await admin.raw("INSERT INTO voucher (code, market_id, status) VALUES (?, ?, 'idle')", [id, MARKET])
    await admin.raw(`INSERT INTO entitlement_instance
      (id, entitlement_type, state, remaining_amount, policy_snapshot, vat_classification, expires_at, market_id)
      VALUES (?, 'VOUCHER_AMOUNT', 'ACTIVE', 1000, ?::jsonb, 'MPV', '2026-01-01', ?)`,
    [id, JSON.stringify({ voucher_code: id, currency_code: "PLN" }), MARKET])
  }

  beforeAll(async () => {
    if (!/_test$/.test(new URL(process.env.DATABASE_URL as string).pathname)) throw new Error("Only *_test databases are allowed")
    envInstance = process.env.GP_INSTANCE_ID
    process.env.GP_INSTANCE_ID = INSTANCE
    admin = knexFactory({ client: "pg", connection: process.env.DATABASE_URL as string, searchPath: [RUN], pool: { min: 0, max: 2 } })
    await admin.raw(`CREATE SCHEMA ${RUN}`)
    await admin.raw(`GRANT USAGE, CREATE ON SCHEMA ${RUN} TO gp_runtime_recovery_migrator`)
    await admin.raw(`GRANT USAGE ON SCHEMA ${RUN} TO medusa_store, medusa_market_ops`)
    const sql: string[] = []
    await Migration1779022000000.prototype.up.call({ addSql: (s: string) => sql.push(s) })
    await Migration1779024000000.prototype.up.call({ addSql: (s: string) => sql.push(s) })
    await Migration1779026000000.prototype.up.call({ addSql: (s: string) => sql.push(s) })
    await admin.transaction(async (trx) => { for (const s of sql) await trx.raw(s) })
    await admin.raw(`CREATE TABLE entitlement_instance (
      id text PRIMARY KEY, order_id text, entitlement_type text NOT NULL, state text NOT NULL,
      remaining_amount bigint, policy_snapshot jsonb NOT NULL, vat_classification text,
      expires_at timestamptz, market_id text, sales_channel_id text, updated_at timestamptz)`)
    await admin.raw("CREATE TABLE voucher (code text PRIMARY KEY, market_id text, status text NOT NULL, updated_at timestamptz)")
    await admin.raw(`CREATE TABLE voucher_event (id text PRIMARY KEY, voucher_code text, entitlement_id text,
      event_type text, payload jsonb, occurred_at timestamptz, created_at timestamptz)`)
    await admin.raw(`CREATE TABLE webhook_event_processed (event_id text, provider text, market_id text,
      envelope jsonb, received_at timestamptz, PRIMARY KEY (event_id, provider))`)
    await admin.raw(`CREATE TABLE voucher_redemption (redemption_id text PRIMARY KEY, entitlement_id text,
      market_id text, reverses_redemption_id text, kind text, resulting_state text, created_at timestamptz)`)
    for (const table of ["entitlement_instance", "voucher", "webhook_event_processed", "voucher_redemption"]) {
      await admin.raw(`ALTER TABLE ${table} ENABLE ROW LEVEL SECURITY`)
      await admin.raw(`ALTER TABLE ${table} FORCE ROW LEVEL SECURITY`)
      await admin.raw(`CREATE POLICY market_isolation ON ${table} TO medusa_store
        USING (market_id = current_setting('app.gp_market_id', true))
        WITH CHECK (market_id = current_setting('app.gp_market_id', true))`)
      await admin.raw(`GRANT SELECT, INSERT, UPDATE ON ${table} TO medusa_store`)
    }
    await admin.raw("GRANT INSERT ON voucher_event TO medusa_store")
    runtime = knexFactory({ client: "pg", connection: process.env.DATABASE_URL as string, searchPath: [RUN], pool: { min: 0, max: 3 } })
    installRlsPoolHook(runtime as never, logger)
  })

  afterAll(async () => {
    await runtime?.destroy()
    if (admin) {
      await admin.raw(`DROP SCHEMA IF EXISTS ${RUN} CASCADE`)
      await admin.destroy()
    }
    if (envInstance === undefined) delete process.env.GP_INSTANCE_ID
    else process.env.GP_INSTANCE_ID = envInstance
  })

  it("R-11: real factory under system context commits state, code and outbox; only relay publishes", async () => {
    const id = `${RUN}_commit`
    await seed(id)
    const operation = createExpireEntitlementOperationFromScope(scope)
    await expect(operation.expire({ entitlement_id: id })).rejects.toBeInstanceOf(RlsMarketContextRequiredError)
    const [result] = await inMarket(() => operation.expire({ entitlement_id: id, now: new Date("2026-11-28T10:00:00Z") }))
    expect(result).toMatchObject({ new_state: "EXPIRED", idempotent: false })
    expect((await admin.raw("SELECT state FROM entitlement_instance WHERE id = ?", [id])).rows).toEqual([{ state: "EXPIRED" }])
    expect((await admin.raw("SELECT status FROM voucher WHERE code = ?", [id])).rows).toEqual([{ status: "expired" }])
    const rows = (await admin.raw(`SELECT instance_id, market_id, event_type, envelope->'scope'->>'instance_id' AS scope_instance
      FROM domain_event_outbox WHERE entitlement_id = ?`, [id])).rows
    expect(rows).toEqual([{ instance_id: INSTANCE, market_id: MARKET, event_type: "gp.entitlements.entitlement_state_changed.v1", scope_instance: INSTANCE }])
    expect(emitted).not.toHaveBeenCalled()
    const published: EnvelopeV1[] = []
    await inMarket(() => relayOutboxForMarket(runtime as unknown as OutboxKnexLike, {
      instanceId: INSTANCE, marketId: MARKET, publish: async (env) => { published.push(env) }, alarm: async () => undefined,
    }))
    expect(published).toEqual([expect.objectContaining({ payload: expect.objectContaining({ entitlement_id: id }) })])
  })

  it("R-11: input market different from hook GUC rejects outbox and rolls back state, code and audit", async () => {
    const id = `${RUN}_rollback`
    await seed(id)
    const operation = createExpireEntitlementOperationFromScope(scope)
    await expect(inMarket(() => operation.expire({ entitlement_id: id, market_id: "foreign-market", now: new Date("2026-11-28T10:00:00Z") })))
      .rejects.toThrow(/row-level security policy.*domain_event_outbox/)
    expect((await admin.raw("SELECT state FROM entitlement_instance WHERE id = ?", [id])).rows).toEqual([{ state: "ACTIVE" }])
    expect((await admin.raw("SELECT status FROM voucher WHERE code = ?", [id])).rows).toEqual([{ status: "idle" }])
    expect((await admin.raw("SELECT id FROM voucher_event WHERE entitlement_id = ?", [id])).rows).toEqual([])
    expect((await admin.raw("SELECT outbox_id FROM domain_event_outbox WHERE entitlement_id = ?", [id])).rows).toEqual([])
  })

  function refundPayload(id: string) {
    return {
      event_id: `evt_${id}`, request_id: `req_${id}`, payment_intent_id: `pi_${id}`,
      payment_id: `pay_${id}`, order_id: id, market_id: MARKET,
      payment_method_type: "card", processing_country: "PL", currency: "PLN",
      amount_minor: 1000, refund_id: `re_${id}`, refund_amount: 1000,
      refund_reason: "customer_request",
    }
  }

  it("R3/R-2: Stripe payment.refunded commits state, code, dedup and envelope in one PG transaction; replay is inert", async () => {
    const id = `${RUN}_refund_commit`
    await seed(id)
    await admin.raw("UPDATE entitlement_instance SET order_id = ? WHERE id = ?", [id, id])
    emitted.mockClear()
    const workflow = createStripePaymentAuditWorkflowFromScope(scope)
    // No manual ALS/GUC: the production workflow establishes its own context.
    const result = await workflow.process("payment.refunded", refundPayload(id))
    expect(result.refundRevocation?.revoked_entitlement_ids).toEqual([id])
    const ent = (await admin.raw("SELECT state, xmin::text AS tx FROM entitlement_instance WHERE id = ?", [id])).rows[0]
    const code = (await admin.raw("SELECT status, xmin::text AS tx FROM voucher WHERE code = ?", [id])).rows[0]
    const audit = (await admin.raw("SELECT envelope, xmin::text AS tx FROM webhook_event_processed WHERE event_id = ?", [`evt_${id}`])).rows[0]
    const rows = (await admin.raw(`SELECT event_type, envelope, instance_id, market_id, xmin::text AS tx
      FROM domain_event_outbox WHERE envelope->'payload'->>'order_id' = ?`, [id])).rows
    expect(ent.state).toBe("REFUNDED")
    expect(code.status).toBe("refunded")
    expect(audit.envelope.revoked_entitlement_ids).toEqual([id])
    expect(rows).toEqual([expect.objectContaining({
      event_type: "gp.payments.payment_refunded.v1", instance_id: INSTANCE, market_id: MARKET,
      envelope: expect.objectContaining({
        scope: expect.objectContaining({ instance_id: INSTANCE, market_id: MARKET }),
        payload: expect.objectContaining({ order_id: id, refund_amount_minor: 1000, revoked_entitlement_ids: [id] }),
      }),
    })])
    expect(new Set([ent.tx, code.tx, audit.tx, ...rows.map((r: { tx: string }) => r.tx)]).size).toBe(1)
    expect(emitted).not.toHaveBeenCalled()
    const replay = await workflow.process("payment.refunded", refundPayload(id))
    expect(replay.deduplicated).toBe(true)
    expect((await admin.raw("SELECT state, xmin::text AS tx FROM entitlement_instance WHERE id = ?", [id])).rows).toEqual([ent])
    expect((await admin.raw("SELECT status, xmin::text AS tx FROM voucher WHERE code = ?", [id])).rows).toEqual([code])
    expect((await admin.raw("SELECT envelope, xmin::text AS tx FROM webhook_event_processed WHERE event_id = ?", [`evt_${id}`])).rows).toEqual([audit])
    expect((await admin.raw(`SELECT event_type, envelope, instance_id, market_id, xmin::text AS tx
      FROM domain_event_outbox WHERE envelope->'payload'->>'order_id' = ?`, [id])).rows).toEqual(rows)
    expect(emitted).not.toHaveBeenCalled()
  })

  it("R3/R-2: PG refusal of Stripe refund envelope rolls back entitlement, code and webhook dedup", async () => {
    const id = `${RUN}_refund_rollback`
    await seed(id)
    await admin.raw("UPDATE entitlement_instance SET order_id = ? WHERE id = ?", [id, id])
    await admin.raw(`ALTER TABLE domain_event_outbox ADD CONSTRAINT refund_test_refusal
      CHECK (coalesce(envelope->'payload'->>'order_id', '') <> '${id}')`)
    try {
      const workflow = createStripePaymentAuditWorkflowFromScope(scope)
      await expect(workflow.process("payment.refunded", refundPayload(id))).rejects.toThrow(/refund_test_refusal/)
      expect((await admin.raw("SELECT state FROM entitlement_instance WHERE id = ?", [id])).rows).toEqual([{ state: "ACTIVE" }])
      expect((await admin.raw("SELECT status FROM voucher WHERE code = ?", [id])).rows).toEqual([{ status: "idle" }])
      expect((await admin.raw("SELECT event_id FROM webhook_event_processed WHERE event_id = ?", [`evt_${id}`])).rows).toEqual([])
      expect((await admin.raw("SELECT outbox_id FROM domain_event_outbox WHERE envelope->'payload'->>'order_id' = ?", [id])).rows).toEqual([])
    } finally {
      await admin.raw("ALTER TABLE domain_event_outbox DROP CONSTRAINT refund_test_refusal")
    }
    const retry = await createStripePaymentAuditWorkflowFromScope(scope).process("payment.refunded", refundPayload(id))
    expect(retry.deduplicated).toBe(false)
    expect(retry.refundRevocation?.revoked_entitlement_ids).toEqual([id])
    expect((await admin.raw("SELECT state FROM entitlement_instance WHERE id = ?", [id])).rows).toEqual([{ state: "REFUNDED" }])
    expect((await admin.raw("SELECT status FROM voucher WHERE code = ?", [id])).rows).toEqual([{ status: "refunded" }])
    expect((await admin.raw("SELECT count(*)::int AS n FROM webhook_event_processed WHERE event_id = ?", [`evt_${id}`])).rows).toEqual([{ n: 1 }])
    expect((await admin.raw("SELECT count(*)::int AS n FROM domain_event_outbox WHERE envelope->'payload'->>'order_id' = ?", [id])).rows).toEqual([{ n: 1 }])
  })

  it("R-6: instance record without market is written under hook and read only by own instance operator", async () => {
    const id = `${RUN}_instance`
    await inMarket(async () => {
      const client = await createRlsConnectionSource(runtime as never).connect()
      try {
        await client.query("BEGIN")
        await appendInstanceScopedRecordOnClient(client, {
          scope: { instance_id: INSTANCE, market_id: null }, entitlement_id: id,
          event_type: "reissue_lost_code_refused_without_market", occurred_at: "2026-11-28T10:00:00Z",
          idempotency_key: id, payload: { reason: "market_missing", error_code: "GP_STATE_CHANGE_MARKET_REQUIRED" },
        })
        await client.query("COMMIT")
      } catch (err) { await client.query("ROLLBACK"); throw err }
      finally { await client.releaseAsync?.() }
    })
    await expect(inMarket(async () => await runtime.raw("SELECT record FROM instance_state_event_record WHERE entitlement_id = ?", [id])))
      .rejects.toThrow(/permission denied/)
    const req = { auth_context: { actor_type: "user", actor_id: "operator_43" }, scope: { resolve: () => logger } } as unknown as { operatorAuth?: OperatorAuthContext }
    await operatorAuthMiddleware(req as never, {} as never, () => undefined)
    const readAsOperator = (instance: string) => runInOperatorContext({
      operatorAuth: req.operatorAuth, route: "/admin/operator/story-4-3", instanceId: instance, audit: () => undefined,
    }, async () => (await runtime.raw("SELECT entitlement_id, record->'scope'->'market_id' AS market_id FROM instance_state_event_record WHERE entitlement_id = ?", [id])).rows)
    expect(await readAsOperator(INSTANCE)).toEqual([{ entitlement_id: id, market_id: null }])
    expect(await readAsOperator("foreign-instance")).toEqual([])
  })

  it("R-6: instance record rejects missing JSON scope instead of accepting CHECK NULL", async () => {
    await expect(inMarket(async () => await runtime.raw(`INSERT INTO instance_state_event_record
      (id, instance_id, entitlement_id, event_type, record, occurred_at)
      VALUES (?, ?, ?, 'gp.entitlements.entitlement_issued.v1', '{}'::jsonb, now())`,
    [`${RUN}_malformed`, INSTANCE, `${RUN}_malformed`])))
      .rejects.toThrow(/check constraint/)
  })

  it("review KU-278.6: PgPool refusal binds a fresh medusa_store session, commits one alarm and deduplicates replay", async () => {
    const client = new Client({ connectionString: process.env.DATABASE_URL })
    await client.connect()
    try {
      await client.query(`SET search_path TO ${RUN}`)
      await client.query("SET ROLE medusa_store")
      expect((await client.query("SELECT current_setting('app.gp_instance_id', true) AS instance")).rows[0].instance).toBeNull()
      _resetRingBuffer()
      let commits = 0
      const adapter = {
        async query<T = Record<string, unknown>>(sql: string, bindings: ReadonlyArray<unknown> = []) {
          if (sql === "COMMIT" && commits === 0) {
            expect(getRingBuffer().filter(a => a.code === "GP_STATE_CHANGE_MARKET_REQUIRED")).toEqual([])
          }
          const result = await client.query(sql, [...bindings])
          if (sql === "COMMIT") commits++
          return { rows: result.rows as T[], rowCount: result.rowCount }
        },
        release() {},
      }
      const workflow = new StripePaymentAuditWorkflow({ connect: async () => adapter }, undefined, logger)
      const order = `${RUN}_paid_without_market`
      const input = { event_id: `${RUN}_paid_event`, request_id: `${RUN}_paid_request`,
        payment_intent_id: `${RUN}_pi`, payment_id: `${RUN}_payment`, order_id: order,
        market_id: null, amount_minor: 1234, currency: "PLN", payment_method_type: "card", processing_country: "PL" }
      expect((await workflow.process("payment.captured", input)).deduplicated).toBe(false)
      expect(commits).toBe(1)
      const alarms = getRingBuffer().filter(a => a.code === "GP_STATE_CHANGE_MARKET_REQUIRED")
      expect(alarms).toHaveLength(1)
      expect(alarms[0]).toMatchObject({ context: { instance_id: INSTANCE, order_id: order, amount_minor: 1234 } })
      expect((await workflow.process("payment.captured", input)).deduplicated).toBe(true)
      expect(getRingBuffer().filter(a => a.code === "GP_STATE_CHANGE_MARKET_REQUIRED")).toEqual(alarms)
      const persisted = (await admin.raw(`SELECT instance_id, record FROM instance_state_event_record WHERE record->'payload'->>'order_id' = ?`, [order])).rows
      expect(persisted).toHaveLength(1)
      expect(persisted[0]).toMatchObject({ instance_id: INSTANCE, record: {
        event_type: "entitlement_genesis_active_refused_without_market",
        payload: { order_id: order, amount_minor: 1234, error_code: "GP_STATE_CHANGE_MARKET_REQUIRED" },
      } })
      expect((await admin.raw("SELECT count(*)::int AS n FROM entitlement_instance WHERE order_id = ?", [order])).rows[0].n).toBe(0)
      expect((await admin.raw("SELECT count(*)::int AS n FROM domain_event_outbox WHERE envelope->'payload'->>'order_id' = ?", [order])).rows[0].n).toBe(0)
      expect((await client.query("SELECT current_setting('app.gp_instance_id', true) AS instance")).rows[0].instance).toBe("")
    } finally {
      await client.end()
    }
  })

  it("R-4: equal occurred_at preserves insertion order even when hashes sort in reverse", async () => {
    const id = `${RUN}_tie`
    const keys = [`${RUN}:first`, `${RUN}:second`].sort((a, b) =>
      outboxIdOf(INSTANCE, MARKET, a) > outboxIdOf(INSTANCE, MARKET, b) ? -1 : 1)
    expect(outboxIdOf(INSTANCE, MARKET, keys[0]) > outboxIdOf(INSTANCE, MARKET, keys[1])).toBe(true)
    await inMarket(() => runtime.transaction(async (trx) => {
      for (const key of keys) await appendOutboxEvent(trx as unknown as OutboxKnexLike, {
        schema_version: "1", event_type: "gp.entitlements.entitlement_state_changed.v1",
        occurred_at: "2026-11-28T10:00:00Z", actor: "system", scope: { instance_id: INSTANCE, market_id: MARKET },
        idempotency_key: key, payload: { entitlement_id: id },
      })
    }))
    const seen: string[] = []
    await inMarket(() => relayOutboxForMarket(runtime as unknown as OutboxKnexLike, {
      instanceId: INSTANCE, marketId: MARKET, publish: async (env) => { if (env.payload.entitlement_id === id) seen.push(env.idempotency_key) }, alarm: async () => undefined,
    }))
    expect(seen).toEqual(keys)
  })
})
