import knex, { type Knex } from "knex"
import { ContainerRegistrationKeys } from "@medusajs/framework/utils"
import { installRlsPoolHook, RlsMarketContextRequiredError } from "../../lib/rls-pool-hook"
import { handleStripeRefundIngress } from "../../lib/payment/stripe-refund-ingress"
import { Migration1779018600000 } from "../../modules/voucher/migrations/1779018600000_create_mor_policy_dlq_entry"
import { Migration1779028000000 } from "../../modules/voucher/migrations/1779028000000_refund_ingress_charge_subject"
import { Migration1779026000000 } from "../../modules/voucher/migrations/1779026000000_refund_ingress_instance_dlq"
import { Migration20261128090000AlertDeliveryDurableRow } from "../../migrations/Migration20261128090000AlertDeliveryDurableRow"
import { GET as readRecovery } from "../../api/admin/operator/refund-recovery/route"
import { operatorAuthMiddleware } from "../../middlewares/with-operator-auth"
import { Migration1779022000000 } from "../../modules/voucher/migrations/1779022000000_create_domain_event_outbox"
import { Migration1779024000000 } from "../../modules/voucher/migrations/1779024000000_complete_state_event_outbox"
import { Migration1779030000000 } from "../../modules/voucher/migrations/1779030000000_operator_instance_scope"
import { createIssueRetentionWorkflowFromScope } from "../../modules/voucher/workflows/issue-retention"
import { runInSystemMarketContext } from "../../lib/system-market-context"

const schema = "s51r2_" + Date.now() + "_" + process.pid
const log = { info() {}, warn() {}, error() {} }
describe("Story 5.1 r2 — real PG instance DLQ under installed RLS hook", () => {
  let admin: Knex, runtime: Knex
  let previous: string | undefined
  const input = { id: "evt_pg_r2", type: "charge.refunded", data: { object: {
    id: "ch_pg_r2", payment_intent: "pi_pg_r2", amount: 570, amount_refunded: 150,
    currency: "pln", refunds: { data: [{ id: "re_pg_r2" }] },
  } } }
  const scope = { resolve(key: string): unknown {
    if (key === ContainerRegistrationKeys.PG_CONNECTION) return runtime
    if (key === "logger") return log
    if (key === "gp_market_loader") return { listActive: async () => ["bonbeauty"] }
    if (key === "event_bus") return { emit: jest.fn() }
    throw new Error("unexpected resolve: " + key)
  } }
  beforeAll(async () => {
    if (!/_test$/.test(new URL(process.env.DATABASE_URL as string).pathname)) throw new Error("Only *_test databases")
    previous = process.env.GP_INSTANCE_ID
    process.env.GP_INSTANCE_ID = "gp-test"
    admin = knex({ client: "pg", connection: process.env.DATABASE_URL, searchPath: [schema], pool: { min: 0, max: 2 } })
    await admin.raw(`CREATE SCHEMA ${schema}`)
    await admin.raw(`GRANT USAGE, CREATE ON SCHEMA ${schema} TO gp_runtime_recovery_migrator`)
    await admin.raw(`GRANT USAGE ON SCHEMA ${schema} TO medusa_store, medusa_market_ops`)
    const statements: string[] = []
    for (const Migration of [Migration1779018600000, Migration1779022000000, Migration1779024000000,
      Migration1779026000000, Migration1779028000000, Migration1779030000000,
      Migration20261128090000AlertDeliveryDurableRow]) {
      await Migration.prototype.up.call({ addSql: (sql: string) => statements.push(sql) })
    }
    await admin.transaction(async tx => { for (const sql of statements) await tx.raw(sql) })
    await admin.raw(`CREATE TABLE entitlement_instance (id text PRIMARY KEY,
      entitlement_profile_id text, entitlement_type text, order_id text, state text,
      policy_snapshot jsonb, created_at timestamptz, updated_at timestamptz,
      metadata jsonb, issued_at timestamptz, expires_at timestamptz, market_id text,
      sales_channel_id text, amount numeric)`)
    await admin.raw(`CREATE TABLE voucher (code text PRIMARY KEY, market_id text, seller_id text,
      seller_name text, seller_handle text, product_title text, value_minor integer,
      currency_code text, status text, expires_at timestamptz, created_at timestamptz, updated_at timestamptz)`)
    await admin.raw("GRANT SELECT, INSERT, UPDATE ON entitlement_instance, voucher TO medusa_store")
    await admin.raw(`CREATE TABLE payment_session (id text, payment_collection_id text, data jsonb, deleted_at timestamptz);
      CREATE TABLE order_payment_collection (order_id text, payment_collection_id text, deleted_at timestamptz);
      CREATE TABLE "order" (id text PRIMARY KEY, metadata jsonb, sales_channel_id text, deleted_at timestamptz);
      CREATE TABLE sales_channel (id text PRIMARY KEY, metadata jsonb, deleted_at timestamptz);
      CREATE TABLE webhook_event_processed (event_id text, provider text, market_id text, envelope jsonb,
        received_at timestamptz, PRIMARY KEY(event_id,provider));
      CREATE TABLE voucher_redemption (redemption_id text PRIMARY KEY, entitlement_id text, kind text,
        reverses_redemption_id text, resulting_state text, created_at timestamptz);
      GRANT SELECT ON payment_session, order_payment_collection, "order", sales_channel, voucher_redemption TO medusa_store;
      GRANT SELECT, INSERT, UPDATE ON webhook_event_processed TO medusa_store;
      GRANT UPDATE ON voucher_redemption TO medusa_store`)
    runtime = knex({ client: "pg", connection: process.env.DATABASE_URL, searchPath: [schema], pool: { min: 0, max: 2 } })
    installRlsPoolHook(runtime as never, log)
  })
  afterAll(async () => {
    await runtime?.destroy()
    if (admin) { await admin.raw(`DROP SCHEMA IF EXISTS ${schema} CASCADE`); await admin.destroy() }
    if (previous === undefined) delete process.env.GP_INSTANCE_ID; else process.env.GP_INSTANCE_ID = previous
  })

  it("merge: forward ADR-278 preserves both effective operator policies after refund migrations", async () => {
    const policies = (await admin.raw(`SELECT tablename, policyname, cmd, roles, qual FROM pg_policies
      WHERE schemaname = ? AND policyname IN ('operator_instance_scope', 'operator_instance_read', 'refund_ingress_operator_read')`, [schema])).rows
    expect(policies).toHaveLength(2)
    expect(policies).toEqual(expect.arrayContaining([
      expect.objectContaining({ tablename: "instance_state_event_record", policyname: "operator_instance_scope", cmd: "SELECT", roles: ["medusa_market_ops"] }),
      expect.objectContaining({ tablename: "mor_policy_dlq_entry", policyname: "refund_ingress_operator_read", cmd: "SELECT", roles: ["medusa_market_ops"] }),
    ]))
    expect(policies.find((p: { policyname: string }) => p.policyname === "refund_ingress_operator_read").qual).toContain("stripe-refund-ingress")
  })

  it("partial refund commits an instance row and pending ops alarm; replay deduplicates", async () => {
    expect((await handleStripeRefundIngress(scope, input, log)).status).toBe(200)
    expect((await handleStripeRefundIngress(scope, input, log)).status).toBe(200)
    const rows = (await admin.raw("SELECT * FROM mor_policy_dlq_entry")).rows
    expect(rows).toHaveLength(1)
    expect(rows[0]).toMatchObject({ instance_id: "gp-test", market_id: null, owner_id: "ops-recovery",
      payload_ref: { amount_minor: 150, currency: "PLN", stripe_event_id: "evt_pg_r2", payment_intent_id: "pi_pg_r2" } })
    expect((await admin.raw("SELECT * FROM alert_delivery")).rows).toHaveLength(1)
    await expect(runtime.client.acquireConnection()).rejects.toBeInstanceOf(RlsMarketContextRequiredError)
  })

  it("an alarm failure rolls back the DLQ insert and returns retryable 500", async () => {
    await admin.raw("ALTER TABLE alert_delivery ADD CONSTRAINT r2_mutant_alarm_failure CHECK (source <> 'stripe-refund-ingress') NOT VALID")
    try {
      const second = { ...input, id: "evt_pg_r2_fail" }
      expect((await handleStripeRefundIngress(scope, second, log)).status).toBe(500)
      expect((await admin.raw("SELECT * FROM mor_policy_dlq_entry WHERE event_id = ?", [second.id])).rows).toEqual([])
    } finally { await admin.raw("ALTER TABLE alert_delivery DROP CONSTRAINT r2_mutant_alarm_failure") }
  })

  it("runtime cannot read the marketless DLQ; operator RLS sees only its instance", async () => {
    await admin.transaction(async tx => {
      await tx.raw("SET LOCAL ROLE medusa_store")
      await tx.raw("SELECT set_config('app.gp_instance_id', 'gp-test', true)")
      expect((await tx.raw("SELECT * FROM mor_policy_dlq_entry")).rows).toEqual([])
    })
    for (const [instance, count] of [["gp-test", 1], ["other-instance", 0]] as const) {
      await admin.transaction(async tx => {
        await tx.raw("SET LOCAL ROLE medusa_market_ops")
        await tx.raw("SELECT set_config('app.gp_instance_id', ?, true), set_config('app.gp_operator_scope', 'global', true)", [instance])
        expect((await tx.raw("SELECT * FROM mor_policy_dlq_entry")).rows).toHaveLength(count)
      })
    }
  })

  it("the real operator HTTP handler reads the pending instance DLQ through authenticated context", async () => {
    const req = { scope, method: "GET", path: "/admin/operator/refund-recovery",
      auth_context: { actor_id: "admin_pg_r2", actor_type: "user", auth_identity_id: "auth_pg_r2" } }
    const res = { statusCode: 200, body: {} as any,
      status(code: number) { this.statusCode = code; return this }, json(body: unknown) { this.body = body } }
    await operatorAuthMiddleware(req as never, res as never, () => {})
    await readRecovery(req as never, res as never)
    expect(res.body.refund_recovery).toHaveLength(1)
    expect(res.body.refund_recovery[0].payload_ref.currency).toBe("PLN")
  })

  it("retention reads KWD from the voucher and persists v2 via the actual PG outbox", async () => {
    await admin.raw(`INSERT INTO voucher (code, market_id, value_minor, currency_code, status) VALUES ('code_r2', 'bonbeauty', 500, 'KWD', 'idle')`)
    await admin.raw(`INSERT INTO entitlement_instance (id, entitlement_profile_id, entitlement_type,
      order_id, state, policy_snapshot, created_at, updated_at, market_id)
      VALUES ('ent_r2','profile_r2','VOUCHER_AMOUNT','order_r2','ACTIVE', '{"voucher_code":"code_r2"}', now(), now(), 'bonbeauty')`)
    const result = await runInSystemMarketContext({ markets: ["bonbeauty"], instanceId: "gp-test",
      origin: { surface: "workflow", name: "retention-r2-pg" } },
    () => createIssueRetentionWorkflowFromScope(scope).issueRetention({ entitlement_id: "ent_r2",
      amount: 550, reason: "retention", admin_user_id: "admin_pg_r2" }))
    expect(result[0].event?.payload).toMatchObject({ amount_minor: 550, currency: "KWD" })
    const rows = (await admin.raw("SELECT envelope FROM domain_event_outbox WHERE event_type = 'gp.entitlements.entitlement_retention_issued.v2'")).rows
    expect(rows).toHaveLength(1)
    expect(rows[0].envelope.payload).toMatchObject({ amount_minor: 550, currency: "KWD" })
  })

  it("r3: recovery bez PI wiąże podmiot z charge.id, alarm i dedupe w realnym CHECK", async () => {
    const noPi = { ...input, id: "evt_pg_r3_no_pi", data: { object: {
      ...input.data.object, payment_intent: null, amount_refunded: 570,
    } } }
    try {
      expect((await handleStripeRefundIngress(scope, noPi, log)).status).toBe(200)
      expect((await handleStripeRefundIngress(scope, noPi, log)).status).toBe(200)
      const rows = (await admin.raw("SELECT * FROM mor_policy_dlq_entry WHERE event_id = ?", [noPi.id])).rows
      expect(rows).toHaveLength(1)
      expect(rows[0]).toMatchObject({ subject_id: "ch_pg_r2", reason: "refund_payment_intent_id_missing",
        payload_ref: { payment_intent_id: null, charge_id: "ch_pg_r2", amount_minor: 570, currency: "PLN" } })
      const alarms = (await admin.raw("SELECT * FROM alert_delivery WHERE dedup_key = ?", [rows[0].dlq_entry_id])).rows
      expect(alarms).toHaveLength(1)
      expect(alarms[0].payload.context.charge_id).toBe("ch_pg_r2")
      // Niezgodny subject, brak obu identyfikatorów i niezarejestrowana odmowa
      // nie mogą skorzystać z zamkniętego wyjątku na wiersz bez rynku.
      for (const patch of [
        { subject_id: "ch_wrong" },
        { payload_ref: { ...rows[0].payload_ref, charge_id: null } },
        { reason: "unlisted_reason" },
      ]) {
        const candidate = { ...rows[0], ...patch, dlq_entry_id: rows[0].dlq_entry_id + "_mutant" }
        await expect(admin("mor_policy_dlq_entry").insert(candidate)).rejects.toMatchObject({ code: "23514" })
      }
    } finally {
      await admin.raw("DELETE FROM alert_delivery WHERE payload->'context'->>'stripe_event_id' = ?", [noPi.id])
      await admin.raw("DELETE FROM mor_policy_dlq_entry WHERE event_id = ?", [noPi.id])
    }
  })

  it.each([
    ["refund_redemptions_reversed_nonterminal", "ACTIVE"],
    ["refund_entitlement_transition_invalid", "UNKNOWN_STATE"],
  ])("r3 PG: %s cofa mutację i dedupe, potem zapisuje recovery i alarm", async (reason, state) => {
    const tag = reason, order = "order_" + tag, pi = "pi_" + tag, evt = "evt_" + tag
    const prior = "prior_" + tag, defective = "defective_" + tag
    await admin("order").insert({ id: order, metadata: { market_id: "bonbeauty" } })
    await admin("payment_session").insert({ id: "ps_" + tag, payment_collection_id: tag, data: { id: pi } })
    await admin("order_payment_collection").insert({ order_id: order, payment_collection_id: tag })
    await admin("entitlement_instance").insert([
      { id: prior, order_id: order, state: "ACTIVE", entitlement_type: "CREDIT_PACK", market_id: "bonbeauty" },
      { id: defective, order_id: order, state, entitlement_type: "CREDIT_PACK", market_id: "bonbeauty" },
    ])
    if (reason === "refund_redemptions_reversed_nonterminal") {
      await admin("voucher_redemption").insert([
        { redemption_id: "red_" + tag, entitlement_id: defective, kind: "REDEMPTION", created_at: new Date() },
        { redemption_id: "rev_" + tag, entitlement_id: defective, kind: "REVERSAL", reverses_redemption_id: "red_" + tag,
          resulting_state: "REDEEMED_FULL", created_at: new Date() },
      ])
    }
    const full = { ...input, id: evt, data: { object: { ...input.data.object, payment_intent: pi, amount_refunded: 570 } } }
    try {
      for (let replay = 0; replay < 2; replay++) {
        const response = await handleStripeRefundIngress(scope, full, log)
        expect(response.status).toBe(200)
        expect(response.body).toMatchObject({ reason, recovery_recorded: true })
      }
      expect((await admin("entitlement_instance").where({ id: prior }).first()).state).toBe("ACTIVE")
      expect((await admin("entitlement_instance").where({ id: defective }).first()).state).toBe(state)
      expect(await admin("webhook_event_processed").where({ event_id: evt + ":refund:" + order })).toEqual([])
      const rows = await admin("mor_policy_dlq_entry").where({ event_id: evt })
      expect(rows).toHaveLength(1)
      expect(rows[0].payload_ref.workflow_refusal).toEqual({ entitlement_id: defective, order_id: order, state })
      expect(await admin("alert_delivery").where({ dedup_key: rows[0].dlq_entry_id })).toHaveLength(1)
    } finally {
      await admin.raw("DELETE FROM alert_delivery WHERE payload->'context'->>'stripe_event_id' = ?", [evt])
      await admin("mor_policy_dlq_entry").where({ event_id: evt }).delete()
      await admin("voucher_redemption").where({ entitlement_id: defective }).delete()
      await admin("entitlement_instance").whereIn("id", [prior, defective]).delete()
      await admin("order_payment_collection").where({ order_id: order }).delete()
      await admin("payment_session").where({ payment_collection_id: tag }).delete()
      await admin("order").where({ id: order }).delete()
    }
  })
})
