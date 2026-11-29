import knex, { type Knex } from "knex"
import { ContainerRegistrationKeys } from "@medusajs/framework/utils"
import { installRlsPoolHook, RlsMarketContextRequiredError } from "../../lib/rls-pool-hook"
import { handleStripeRefundIngress } from "../../lib/payment/stripe-refund-ingress"
import { Migration1779018600000 } from "../../modules/voucher/migrations/1779018600000_create_mor_policy_dlq_entry"
import { Migration1779026000000 } from "../../modules/voucher/migrations/1779026000000_refund_ingress_instance_dlq"
import { Migration20261128090000AlertDeliveryDurableRow } from "../../migrations/Migration20261128090000AlertDeliveryDurableRow"
import { GET as readRecovery } from "../../api/admin/operator/refund-recovery/route"
import { operatorAuthMiddleware } from "../../middlewares/with-operator-auth"
import { Migration1779022000000 } from "../../modules/voucher/migrations/1779022000000_create_domain_event_outbox"
import { Migration1779024000000 } from "../../modules/voucher/migrations/1779024000000_complete_state_event_outbox"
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
    for (const Migration of [Migration1779018600000, Migration1779026000000, Migration20261128090000AlertDeliveryDurableRow, Migration1779022000000, Migration1779024000000]) {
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
    runtime = knex({ client: "pg", connection: process.env.DATABASE_URL, searchPath: [schema], pool: { min: 0, max: 2 } })
    installRlsPoolHook(runtime as never, log)
  })
  afterAll(async () => {
    await runtime?.destroy()
    if (admin) { await admin.raw(`DROP SCHEMA IF EXISTS ${schema} CASCADE`); await admin.destroy() }
    if (previous === undefined) delete process.env.GP_INSTANCE_ID; else process.env.GP_INSTANCE_ID = previous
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
})
