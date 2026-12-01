/**
 * v1.17.0 Story 5.4 AC4 (KU-65.3) — wymuszona kolizja `redemption_id` przy zapisie
 * jest odmówiona z NAZWANYM powodem (`redemption_id_collision`).
 *
 * Dwa poziomy:
 *  - adapter PG na kliencie zwracającym błąd Postgresa 23505 na
 *    `voucher_redemption_redemption_id_key` (zawsze, bez bazy);
 *  - realny PostgreSQL (`*_test` stacka gp-test, 55432): tabela tymczasowa
 *    `LIKE public.voucher_redemption INCLUDING ALL` w transakcji z ROLLBACK —
 *    przebieg żywy włączany `GP_STORY_5_4_PG_LIVE=1`
 *    (`pnpm run test:integration:story-5-4-redemption-id-pg`).
 */
import { afterAll, beforeAll, describe, expect, it } from "@jest/globals"
import knex, { type Knex } from "knex"
import { toKnexPositionalSql } from "../../../lib/knex-positional-sql"
import { EntitlementInstanceState } from "../models/entitlement"
import {
  PostgresRedeemPartialTx,
  REDEMPTION_ID_COLLISION_REASON,
  REDEMPTION_ID_UNIQUE_CONSTRAINT,
  REDEMPTION_KIND_REDEMPTION,
  RedemptionIdCollisionError,
} from "../workflows/redeem-partial-entitlement"

const record = (idempotencyKey: string, redemptionId: string) => ({
  entitlement_id: "ent_5_4_collision", idempotency_key: idempotencyKey, redemption_id: redemptionId,
  amount_minor: 100, resulting_state: EntitlementInstanceState.REDEEMED_PARTIAL, remaining_after_minor: 100,
  kind: REDEMPTION_KIND_REDEMPTION, reverses_redemption_id: null, market_id: "bonbeauty",
  purchase_market_id: "bonbeauty", redemption_market_id: "bonbeauty", issued_gross_minor: 200, created_at: Date.now(),
}) as any

describe("Story 5.4 AC4 — adapter PG mapuje 23505 na redemption_id na nazwaną odmowę", () => {
  it("23505 + voucher_redemption_redemption_id_key → RedemptionIdCollisionError(reason)", async () => {
    const client = {
      async query() {
        throw Object.assign(new Error("duplicate key"), { code: "23505", constraint: REDEMPTION_ID_UNIQUE_CONSTRAINT })
      },
    }
    const err = await new PostgresRedeemPartialTx(client as any).insertRedemption(record("k1", "b".repeat(64))).catch((e) => e)
    expect(err).toBeInstanceOf(RedemptionIdCollisionError)
    expect(err.reason).toBe(REDEMPTION_ID_COLLISION_REASON)
  })

  it("inny błąd 23505 (inny constraint) nie jest przemianowany", async () => {
    const client = { async query() { throw Object.assign(new Error("dup"), { code: "23505", constraint: "other_key" }) } }
    const err = await new PostgresRedeemPartialTx(client as any).insertRedemption(record("k1", "c".repeat(64))).catch((e) => e)
    expect(err).not.toBeInstanceOf(RedemptionIdCollisionError)
  })
})

const DATABASE_URL = process.env.DATABASE_URL ?? ""
const LIVE = process.env.GP_STORY_5_4_PG_LIVE === "1" && /_test(\?|$)/.test(DATABASE_URL)
const runLive = LIVE ? describe : describe.skip

runLive("Story 5.4 AC4 KU-65.3 — realny PostgreSQL: kolizja redemption_id odmówiona", () => {
  let db: Knex
  let tx: Knex.Transaction
  beforeAll(async () => {
    db = knex({ client: "pg", connection: DATABASE_URL, pool: { min: 0, max: 1 } })
    tx = await db.transaction()
    await tx.raw("CREATE TEMP TABLE voucher_redemption (LIKE public.voucher_redemption INCLUDING ALL) ON COMMIT DROP")
  })
  afterAll(async () => {
    await tx?.rollback().catch(() => undefined)
    await db?.destroy()
  })

  it("druga trójka z tym samym redemption_id → RedemptionIdCollisionError z reason", async () => {
    const client = {
      async query(sql: string, values: readonly unknown[] = []) {
        const q = toKnexPositionalSql(sql, values)
        const result = await tx.raw(q.text, q.bindings as Knex.RawBinding[])
        return { rows: result.rows, rowCount: result.rowCount }
      },
    }
    const pgTx = new PostgresRedeemPartialTx(client as any)
    const id = "d".repeat(64)
    await expect(pgTx.insertRedemption(record("k-first", id))).resolves.toEqual({ inserted: true })
    const err = await pgTx.insertRedemption(record("k-second", id)).catch((e) => e)
    expect(err).toBeInstanceOf(RedemptionIdCollisionError)
    expect(err.reason).toBe(REDEMPTION_ID_COLLISION_REASON)
  })
})
