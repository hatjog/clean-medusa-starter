/**
 * v1.17.0 Story 5.1 AC1 (FR-12 T2, AD-63, ADR-263, DW-15-310) — jeden typ
 * kwotowy na realnym PostgreSQL.
 *
 * Zakup N=2 pozycji o RÓŻNYCH kwotach; node-pg zwraca `order_line_item.unit_price`
 * (NUMERIC) jako STRING (`'420.00'`). Fabryka workflow rozwiązuje
 * PG_CONNECTION z Knexa i przetwarza payment.captured; przechwycona emisja
 * entitlement_issued.v1 niesie kwotę TEJ linii, nigdy kwotę PI.
 *
 * Kontrola ujemna KU-63.2 (mutant wypływu) jest opisana w
 * `_bmad-output/releases/v1.17.0/implementation-artifacts/evidence/5-1/ku-63-2-mutant.md`.
 *
 * Baza: WYŁĄCZNIE `*_test` stacka gp-test (straż `integration-tests/setup.js`);
 * całość w temp tables + ROLLBACK.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "@jest/globals"
import knex, { type Knex } from "knex"
import { ContainerRegistrationKeys, Modules } from "@medusajs/framework/utils"
import { toKnexPositionalSql } from "../../lib/knex-positional-sql"

import {
  MissingVoucherLineAmountError,
  issueEntitlementsForAllLineItems,
} from "../../workflows/entitlements/issue-entitlement"
import { createStripePaymentAuditWorkflowFromScope, type StripePaymentAuditPayload } from "../../workflows/payment/stripe-payment-audit"

import { fromPgInt8, fromPgNumeric, majorDecimalToMinorUnits } from "../../lib/payment/numeric-minor"

process.env.GP_INSTANCE_ID = "gp-test"

const DATABASE_URL = process.env.DATABASE_URL
const runOrSkip = DATABASE_URL ? describe : describe.skip

const ORDER_ID = "order_5_1_n2"
const MARKET_ID = "bonbeauty"
const PI_AMOUNT_MINOR = 570 // kwota CAŁEGO PaymentIntentu (420 + 150)

const LINE_PROFILE = JSON.stringify({
  entitlement_profile: {
    profile_id: "voucher-rezerwacja-otwarta",
    entitlement_type: "VOUCHER_SERVICE",
    currency: "PLN",
    policy: { validity_months: 12 },
  },
})

runOrSkip("Story 5.1 AC1 — jeden typ kwotowy MinorUnits na realnym PG", () => {
  let db: Knex
  let tx: Knex.Transaction
  const client = {
    async query<T = Record<string, unknown>>(sql: string, values: readonly unknown[] = []) {
      const query = toKnexPositionalSql(sql, values)
      const result = await tx.raw(query.text, query.bindings as Knex.RawBinding[])
      return { rows: result.rows as T[], rowCount: result.rowCount as number }
    },
  }

  beforeAll(async () => {
    db = knex({ client: "pg", connection: DATABASE_URL, pool: { min: 0, max: 1 } })
  })

  afterAll(async () => {
    await tx?.rollback()
    await db?.destroy()
  })

  beforeEach(async () => {
    await tx?.rollback()
    tx = await db.transaction()
    const statements = [
      `CREATE TEMP TABLE domain_event_outbox (
        outbox_id text PRIMARY KEY, instance_id text NOT NULL, market_id text NOT NULL,
        entitlement_id text NOT NULL, event_type text NOT NULL, contract_version text NOT NULL,
        idempotency_key text NOT NULL, envelope jsonb NOT NULL, occurred_at timestamptz NOT NULL,
        append_seq bigint GENERATED ALWAYS AS IDENTITY
      ) ON COMMIT DROP`,
      `CREATE TEMP TABLE webhook_event_processed (
         event_id text NOT NULL, provider text NOT NULL, market_id text,
         envelope jsonb NOT NULL, received_at timestamptz NOT NULL,
         PRIMARY KEY (event_id, provider)
       ) ON COMMIT DROP`,
      `CREATE TEMP TABLE event_processed (
         external_id text NOT NULL, event_type text NOT NULL, processed_at bigint NOT NULL,
         purchase_key text, instance_id text, market_id text, PRIMARY KEY (external_id, event_type)
       ) ON COMMIT DROP`,
      `CREATE TEMP TABLE owed_unit_effect_barrier (
         owed_business_unit_key text PRIMARY KEY, payment_intent_id text NOT NULL,
         order_id text NOT NULL, instance_id text NOT NULL, market_id text NOT NULL,
         claimed_by_path text NOT NULL
       ) ON COMMIT DROP`,
      `CREATE TEMP TABLE mor_policy_dlq_entry (
         dlq_entry_id text PRIMARY KEY, instance_id text NOT NULL, market_id text NOT NULL,
         state text NOT NULL, owner_type text NOT NULL, owner_id text NOT NULL,
         deadline timestamptz NOT NULL, occurred_at timestamptz NOT NULL,
         closure_path text NOT NULL, resolution_evidence jsonb,
         provenance_kind text NOT NULL, provenance_source text NOT NULL,
         tier text NOT NULL, classification text NOT NULL, failure_mode text NOT NULL,
         sqlstate text, is_retryable boolean NOT NULL, reason text NOT NULL,
         source_job text NOT NULL, event_class text NOT NULL, event_id text NOT NULL, subject_id text NOT NULL
       ) ON COMMIT DROP`,
      `CREATE TEMP TABLE alert_delivery (
         alert_id text PRIMARY KEY, source text NOT NULL, market_key text NOT NULL,
         dedup_key text NOT NULL, alert_day date NOT NULL, alert_code text NOT NULL,
         severity text NOT NULL, payload jsonb NOT NULL, max_attempts integer NOT NULL,
         next_attempt_at timestamptz NOT NULL,
         UNIQUE (source, market_key, dedup_key, alert_day)
       ) ON COMMIT DROP`,
      `CREATE TEMP TABLE order_line_item (
         id text PRIMARY KEY, product_id text, unit_price numeric NOT NULL,
         title text, metadata jsonb, deleted_at timestamptz
       ) ON COMMIT DROP`,
      `CREATE TEMP TABLE order_item (
         order_id text NOT NULL, item_id text NOT NULL, quantity numeric NOT NULL DEFAULT 1,
         created_at timestamptz NOT NULL, deleted_at timestamptz
       ) ON COMMIT DROP`,
      `CREATE TEMP TABLE product (
         id text PRIMARY KEY, title text, metadata jsonb, deleted_at timestamptz
       ) ON COMMIT DROP`,
      `CREATE TEMP TABLE product_product_seller_seller (
         product_id text NOT NULL, seller_id text NOT NULL, deleted_at timestamptz
       ) ON COMMIT DROP`,
      `CREATE TEMP TABLE seller (
         id text PRIMARY KEY, name text NOT NULL, handle text NOT NULL,
         status text, deleted_at timestamptz
       ) ON COMMIT DROP`,
      `CREATE TEMP TABLE voucher (
         code text PRIMARY KEY, market_id text, seller_id text NOT NULL,
         seller_name text NOT NULL, seller_handle text NOT NULL,
         product_title text NOT NULL, value_minor integer NOT NULL,
         currency_code text NOT NULL, status text NOT NULL,
         expires_at timestamptz, created_at timestamptz NOT NULL,
         updated_at timestamptz NOT NULL
       ) ON COMMIT DROP`,
      `CREATE TEMP TABLE entitlement_instance (
         id text PRIMARY KEY, entitlement_profile_id text NOT NULL,
         entitlement_type text NOT NULL, order_id text NOT NULL,
         line_item_id text, state text NOT NULL, policy_snapshot jsonb NOT NULL,
         market_id text, claim_token text, recipient_customer_id text,
         expires_at timestamptz, created_at timestamptz NOT NULL,
         updated_at timestamptz NOT NULL
       ) ON COMMIT DROP`,
    ]
    for (const statement of statements) await client.query(statement)
    await client.query(
      `INSERT INTO product (id, title, metadata) VALUES
       ('prod_5_1_a', 'Voucher A', NULL), ('prod_5_1_b', 'Voucher B', NULL)`
    )
    await client.query(
      `INSERT INTO seller (id, name, handle, status) VALUES ('sel_5_1', 'Salon 5.1', 'salon-5-1', 'open')`
    )
    await client.query(
      `INSERT INTO product_product_seller_seller (product_id, seller_id) VALUES
       ('prod_5_1_a', 'sel_5_1'), ('prod_5_1_b', 'sel_5_1')`
    )
  })

  async function seedLines(priceA: string, priceB: string) {
    await client.query(
      `INSERT INTO order_line_item (id, product_id, unit_price, title, metadata) VALUES
       ('li_5_1_a', 'prod_5_1_a', $1::numeric, 'Voucher A', $3::jsonb),
       ('li_5_1_b', 'prod_5_1_b', $2::numeric, 'Voucher B', $3::jsonb)`,
      [priceA, priceB, LINE_PROFILE]
    )
    await client.query(
      `INSERT INTO order_item (order_id, item_id, created_at) VALUES
       ($1, 'li_5_1_a', NOW() - interval '1 second'), ($1, 'li_5_1_b', NOW())`,
      [ORDER_ID]
    )
  }

  const emitted: { name: string; data: unknown }[] = []
  function workflow() {
    emitted.length = 0
    return createStripePaymentAuditWorkflowFromScope({
      resolve(key: string) {
        if (key === ContainerRegistrationKeys.PG_CONNECTION) return tx
        if (key === Modules.EVENT_BUS) return { emit: async (event: { name: string; data: unknown }) => { emitted.push(event) } }
        if (key === "logger") return { info() {}, warn() {}, error() {} }
        throw new Error("unexpected scope key")
      },
    })
  }

  function payload(eventId = "evt_5_1_n2"): StripePaymentAuditPayload {
    return {
      event_id: eventId,
      request_id: "request_5_1_n2",
      order_id: ORDER_ID,
      payment_intent_id: "pi_5_1_n2",
      market_id: MARKET_ID,
      payment_method_type: "card",
      processing_country: "PL",
      amount_minor: PI_AMOUNT_MINOR,
      currency: "PLN",
      entitlement_profile: null,
    }
  }

  function issue() {
    return issueEntitlementsForAllLineItems(
      client as never,
      {
        event_id: "evt_5_1_n2",
        order_id: ORDER_ID,
        payment_intent_id: "pi_5_1_n2",
        market_id: MARKET_ID,
        amount_minor: PI_AMOUNT_MINOR,
        currency: "PLN",
        entitlement_profile: null,
      },
      new Date("2026-11-28T12:00:00.000Z")
    )
  }

  it("KU-63.1: N=2, NUMERIC jako string z node-pg ⇒ entitlement_issued.v1 niesie kwotę linii, nie kwotę PI", async () => {
    await seedLines("420.00", "150.00")
    const raw = (
      await client.query(`SELECT unit_price FROM order_line_item ORDER BY id`)
    ).rows.map((r) => r.unit_price)
    // Kontrola dodatnia warunku zadania: node-pg zwraca NUMERIC jako STRING.
    expect(raw).toEqual(["420.00", "150.00"])

    const result = await workflow().process("payment.captured", payload(), new Date("2026-11-28T12:00:00.000Z"))
    expect(result.entitlements_all).toHaveLength(2)
    expect(result.entitlements_all?.map((r) => r.line_amount_minor)).toEqual([420, 150])
    expect(emitted).toEqual([])
    const events = (await client.query<{ data: unknown }>(
      "SELECT envelope AS data FROM domain_event_outbox WHERE event_type = 'gp.entitlements.entitlement_issued.v1' ORDER BY append_seq"
    )).rows
    expect(events).toHaveLength(2)
    for (const event of events) {
      expect(event.data).toMatchObject({
        scope: { instance_id: "gp-test", market_id: MARKET_ID },
        payload: { entitlement_type: "VOUCHER_SERVICE", currency: "PLN" },
      })
    }
    const amounts = events.map((e) => (e.data as { payload: { amount_minor: number } }).payload.amount_minor)
    expect(amounts).toEqual([420, 150])
    expect(amounts.every(Number.isSafeInteger)).toBe(true)
    expect(amounts).not.toContain(PI_AMOUNT_MINOR)

    // Wypływ do postingu: snapshot polityki i wartość kodu = kwota linii.
    const persisted = (
      await client.query(
        `SELECT ei.line_item_id, ei.policy_snapshot->>'amount_minor' AS snapshot_amount,
                v.value_minor
           FROM entitlement_instance ei
           JOIN voucher v ON v.code = ei.policy_snapshot->>'voucher_code'
          ORDER BY ei.line_item_id`
      )
    ).rows
    expect(persisted).toEqual([
      { line_item_id: "li_5_1_a", snapshot_amount: "420", value_minor: 420 },
      { line_item_id: "li_5_1_b", snapshot_amount: "150", value_minor: 150 },
    ])
  })

  it("KU-63.5: cena linii z ułamkiem grosza ('420.5') ⇒ odmowa MissingVoucherLineAmountError, nie obcięcie", async () => {
    await seedLines("420.5", "150.00")
    await expect(issue()).rejects.toBeInstanceOf(MissingVoucherLineAmountError)
  })
  it("DW-15-309 R-5: MissingVoucherLineAmountError w drugiej linii cofa cały skutek jednostki", async () => {
    await seedLines("420.00", "150.5")
    const result = await workflow().process("payment.captured", payload())
    expect(result.envelope.entitlement_issue_blocked_reason).toBe("missing_line_amount")
    expect(result.entitlements_all).toBeUndefined()
    expect(emitted.filter((event) => event.name === "gp.entitlements.entitlement_issued.v1")).toHaveLength(0)
    for (const table of ["entitlement_instance", "voucher", "owed_unit_effect_barrier", "event_processed"]) {
      expect((await client.query("SELECT * FROM " + table)).rows).toHaveLength(0)
    }
    const audit = (await client.query<{ envelope: Record<string, unknown> }>("SELECT envelope FROM webhook_event_processed")).rows
    expect(audit[0].envelope.entitlement_issue_blocked_reason).toBe("missing_line_amount")
  })

  it("KU-63.7: NUMERIC JPY/KWD z PG zachowują wykładnik 0/3 bez mnożnika 100", async () => {
    const value = (await client.query("SELECT '420.00'::numeric AS jpy, '1234.000'::numeric AS kwd, '420'::bigint AS int8")).rows[0]
    expect(typeof value.jpy).toBe("string")
    expect(typeof value.int8).toBe("string")
    expect(fromPgNumeric(value.jpy)).toBe(majorDecimalToMinorUnits("420", "JPY"))
    expect(fromPgNumeric(value.kwd)).toBe(majorDecimalToMinorUnits("1.234", "KWD"))
    expect(fromPgInt8(value.int8)).toBe(420)
  })

  async function seedMissingBridge(code: string | null = null) {
    await client.query(
      `INSERT INTO entitlement_instance
       (id, entitlement_profile_id, entitlement_type, order_id, line_item_id, state,
        policy_snapshot, market_id, created_at, updated_at)
       VALUES ('ent_5_1_no_bridge', 'voucher-profile', 'VOUCHER_SERVICE', $1,
               'line_no_bridge', 'ACTIVE', $2::jsonb, $3, NOW(), NOW())`,
      [ORDER_ID, JSON.stringify(code ? { voucher_code: code } : {}), MARKET_ID]
    )
  }

  it.each([null, "BO-MISSING-5-1"])("KU-63.4: zwrot z mostem %s ⇒ recovery + trwały alarm w PG, bez retry i backfillu", async (code) => {
    await seedMissingBridge(code)
    const audit = workflow()
    const refund = { ...payload("evt_5_1_refund"), refund_id: "re_5_1", refund_amount: PI_AMOUNT_MINOR }
    const result = await audit.process("payment.refunded", refund, new Date("2026-11-28T12:00:00.000Z"))
    expect(result.refundRevocation?.bridge_recovery_ids).toHaveLength(1)
    expect(result.refundRevocation?.revoked_entitlement_ids).toEqual([])
    const recovery = (await client.query(
      `SELECT instance_id, market_id, owner_type, owner_id, state, subject_id,
              EXTRACT(EPOCH FROM deadline - occurred_at)::integer AS deadline_seconds
         FROM mor_policy_dlq_entry`
    )).rows
    expect(recovery).toEqual([{
      instance_id: "gp-test", market_id: MARKET_ID, owner_type: "operator_role",
      owner_id: "ops-recovery", state: "dlq_pending_ops_review", subject_id: "ent_5_1_no_bridge",
      deadline_seconds: 86400,
    }])
    const alarms = (await client.query("SELECT alert_code FROM alert_delivery")).rows
    expect(alarms).toEqual([{ alert_code: "GP_REFUND_VOUCHER_BRIDGE_MISSING" }])
    const replay = await audit.process("payment.refunded", refund)
    expect(replay.deduplicated).toBe(true)
    expect((await client.query("SELECT dlq_entry_id FROM mor_policy_dlq_entry")).rows).toHaveLength(1)
    expect((await client.query("SELECT alert_id FROM alert_delivery")).rows).toHaveLength(1)
    expect((await client.query("SELECT code FROM voucher")).rows).toHaveLength(0)
    expect((await client.query("SELECT policy_snapshot FROM entitlement_instance")).rows)
      .toEqual([{ policy_snapshot: code ? { voucher_code: code } : {} }])
  })

  it("KU-63.4: awaria zapisu alarmu wycofuje recovery i dedupe, zdarzenie zostaje do ponowienia", async () => {
    await seedMissingBridge()
    await client.query("ALTER TABLE alert_delivery ADD CONSTRAINT reject_refund_alarm CHECK (false)")
    await expect(workflow().process("payment.refunded", {
      ...payload("evt_5_1_refund_storage_fail"), refund_id: "re_5_1", refund_amount: PI_AMOUNT_MINOR,
    })).rejects.toThrow()
    expect((await client.query("SELECT dlq_entry_id FROM mor_policy_dlq_entry")).rows).toHaveLength(0)
    expect((await client.query("SELECT event_id FROM webhook_event_processed")).rows).toHaveLength(0)
    expect((await client.query("SELECT state FROM entitlement_instance")).rows).toEqual([{ state: "ACTIVE" }])
  })

})
