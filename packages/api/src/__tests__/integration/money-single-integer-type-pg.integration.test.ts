/**
 * v1.17.0 Story 5.1 AC1 (FR-12 T2, AD-63, ADR-263, DW-15-310) — jeden typ
 * kwotowy na realnym PostgreSQL.
 *
 * Zakup N=2 pozycji o RÓŻNYCH kwotach; node-pg zwraca `order_line_item.unit_price`
 * (NUMERIC) jako STRING (`'42000.00'`). Rdzeń wystawienia ścieżki
 * `payment.captured` (`issueEntitlementsForAllLineItems`) zamienia ją na
 * `MinorUnits` modułu granicy, a koperta `entitlement_issued.v1`
 * (`buildEntitlementIssuedEvent`) niesie kwotę TEJ linii — nigdy kwotę PI.
 *
 * Kontrola ujemna KU-63.2 (mutant wypływu) jest opisana w
 * `_bmad-output/releases/v1.17.0/implementation-artifacts/evidence/5-1/ku-63-2-mutant.md`.
 *
 * Baza: WYŁĄCZNIE `*_test` stacka gp-test (straż `integration-tests/setup.js`);
 * całość w temp tables + ROLLBACK.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "@jest/globals"
import { Pool, type PoolClient } from "pg"

import {
  MissingVoucherLineAmountError,
  issueEntitlementsForAllLineItems,
} from "../../workflows/entitlements/issue-entitlement"
import { buildEntitlementIssuedEvent } from "../../workflows/payment/stripe-payment-audit"

process.env.GP_INSTANCE_ID = "gp-test"

const DATABASE_URL = process.env.DATABASE_URL
const runOrSkip = DATABASE_URL ? describe : describe.skip

const ORDER_ID = "order_5_1_n2"
const MARKET_ID = "bonbeauty"
const PI_AMOUNT_MINOR = 57000 // kwota CAŁEGO PaymentIntentu (42000 + 15000)

const LINE_PROFILE = JSON.stringify({
  entitlement_profile: {
    profile_id: "voucher-rezerwacja-otwarta",
    entitlement_type: "VOUCHER_SERVICE",
    currency: "PLN",
    policy: { validity_months: 12 },
  },
})

runOrSkip("Story 5.1 AC1 — jeden typ kwotowy MinorUnits na realnym PG", () => {
  let pool: Pool
  let client: PoolClient

  beforeAll(async () => {
    pool = new Pool({ connectionString: DATABASE_URL, max: 1 })
    client = await pool.connect()
  })

  afterAll(async () => {
    await client?.query("ROLLBACK").catch(() => undefined)
    client?.release()
    await pool?.end()
  })

  beforeEach(async () => {
    await client.query("ROLLBACK")
    await client.query("BEGIN")
    const statements = [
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
    await seedLines("42000.00", "15000.00")
    const raw = (
      await client.query(`SELECT unit_price FROM order_line_item ORDER BY id`)
    ).rows.map((r) => r.unit_price)
    // Kontrola dodatnia warunku zadania: node-pg zwraca NUMERIC jako STRING.
    expect(raw).toEqual(["42000.00", "15000.00"])

    const multi = await issue()
    expect(multi.results).toHaveLength(2)
    expect(multi.results.map((r) => r.line_amount_minor)).toEqual([42000, 15000])
    for (const r of multi.results) {
      expect(Number.isSafeInteger(r.line_amount_minor)).toBe(true)
    }

    const events = multi.results.map((r) =>
      buildEntitlementIssuedEvent(
        r,
        r.line_amount_minor!,
        { order_id: ORDER_ID, payment_intent_id: "pi_5_1_n2", amount_minor: PI_AMOUNT_MINOR, currency: "PLN" },
        new Date("2026-11-28T12:00:00.000Z")
      )
    )
    expect(events.map((e) => e.payload.amount_minor)).toEqual([42000, 15000])
    expect(events.map((e) => e.payload.amount_minor)).not.toContain(PI_AMOUNT_MINOR)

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
      { line_item_id: "li_5_1_a", snapshot_amount: "42000", value_minor: 42000 },
      { line_item_id: "li_5_1_b", snapshot_amount: "15000", value_minor: 15000 },
    ])
  })

  it("KU-63.5: cena linii z ułamkiem grosza ('420.5') ⇒ odmowa MissingVoucherLineAmountError, nie obcięcie", async () => {
    await seedLines("420.5", "15000.00")
    await expect(issue()).rejects.toBeInstanceOf(MissingVoucherLineAmountError)
  })
})
