/**
 * v1.17.0 Story 8.3 AC2 (FR-25 T1, AD-71, ADR-270) — porażka kompensacji
 * autoryzacji płatności: wrapper GP zapisuje wiersz alarmu (`alert_delivery`,
 * mechanizm 8.1) i woła `deliverAlert` na REALNYM PG.
 *
 * Profil: `pnpm run test:integration:story-8-3-compensation-alarm-pg`
 * Baza: wyłącznie `*_pg_test` / `gp_story_*_test` stacka gp-test (55432).
 * Wiersz `money_path_compensation_failure` na PG mierzy profil
 * `test:integration:story-4-2-compensation-failure-pg`.
 */
import { afterAll, beforeAll, describe, expect, it } from "@jest/globals"
import { Pool } from "pg"

import {
  ALERT_DELIVERY_TABLE,
  Migration20261128090000AlertDeliveryDurableRow,
} from "../migrations/Migration20261128090000AlertDeliveryDurableRow"
import {
  CART_COMPLETION_ALARM_SOURCE,
  cartCompletionAlarmDeps,
  deliverCompensationFailureAlarm,
} from "../api/middlewares/cart-completion-authorization-guard"
import { COMPENSATION_FAILURE_ALERT_CODE } from "../lib/payment/money-path-compensation-registry"

const enabled = process.env.GP_RUN_MIGRATION_INTEGRATION === "1" && !!process.env.DATABASE_URL

type MigrationLike = { up(): Promise<void>; down(): Promise<void> }
async function collectSql(direction: "up" | "down"): Promise<string[]> {
  const out: string[] = []
  const m = Object.create(Migration20261128090000AlertDeliveryDurableRow.prototype) as MigrationLike & {
    addSql: (s: string) => void
  }
  m.addSql = (s: string) => {
    out.push(s)
  }
  await m[direction]()
  return out
}

if (!enabled) {
  describe("Story 8.3 — alarm kompensacji (PG)", () => {
    it("NOT_RUN: wymaga GP_RUN_MIGRATION_INTEGRATION=1 i DATABASE_URL (*_test)", () => {
      console.warn("[NOT_RUN] Story 8.3 PG: ustaw GP_RUN_MIGRATION_INTEGRATION=1 i DATABASE_URL")
    })
  })
}

const describeOrNotRun = enabled ? describe : describe.skip

describeOrNotRun("Story 8.3 — alarm kompensacji autoryzacji (PG)", () => {
  let pool: Pool
  const scope = {
    resolve: (key: string) => {
      if (key === "__pg_connection__") return pool
      if (key === "logger") return { info() {}, error() {} }
      throw new Error(`unresolved ${key}`)
    },
  }

  beforeAll(async () => {
    pool = new Pool({ connectionString: process.env.DATABASE_URL, max: 2 })
    const db = await pool.query<{ name: string }>("SELECT current_database() AS name")
    if (!/(_pg_test|^gp_story_[a-z0-9_]+_test)$/.test(db.rows[0]?.name ?? "")) {
      throw new Error(`Story 8.3 PG: odmowa startu na bazie ${db.rows[0]?.name} (wymagana *_pg_test albo gp_story_*_test)`)
    }
    for (const sql of await collectSql("down")) await pool.query(sql)
    for (const sql of await collectSql("up")) await pool.query(sql)
  })

  afterAll(async () => {
    delete cartCompletionAlarmDeps.deliverDeps
    if (pool) {
      for (const sql of await collectSql("down")) await pool.query(sql)
      await pool.end()
    }
  })

  it("AC2 (klasa P): porażka kompensacji ⇒ trwały wiersz alert_delivery + deliverAlert realnym kanałem, wynik zapisany", async () => {
    const sent: Array<{ code: string }> = []
    cartCompletionAlarmDeps.deliverDeps = {
      channels: [{ kind: "webhook", deliver: async (a) => void sent.push({ code: a.code }) }],
    }
    const delivery = await deliverCompensationFailureAlarm({
      scope,
      cartId: "cart_8_3_pg",
      marketId: "mkt_8_3",
      failureCode: "unreversed_authorization",
      detail: "1 sesja bez zyjacego zamowienia (kod 500)",
      registryPersisted: true,
      logger: {},
    })
    expect(delivery?.status).toBe("delivered")
    expect(sent).toEqual([{ code: COMPENSATION_FAILURE_ALERT_CODE }])
    const rows = await pool.query(
      `SELECT source, market_key, dedup_key, alert_code, status, attempt_count, delivered_via, outcome_code FROM ${ALERT_DELIVERY_TABLE}`
    )
    expect(rows.rows).toEqual([
      {
        source: CART_COMPLETION_ALARM_SOURCE,
        market_key: "mkt_8_3",
        dedup_key: `${COMPENSATION_FAILURE_ALERT_CODE}:cart:cart_8_3_pg:unreversed_authorization`,
        alert_code: COMPENSATION_FAILURE_ALERT_CODE,
        status: "delivered",
        attempt_count: 1,
        // Kanał atrapy przyjął wysyłkę, ale nie wystawia odczytu odbioru.
        delivered_via: null,
        outcome_code: expect.stringMatching(/^SENDER_ACCEPTED_UNCONFIRMED:/),
      },
    ])
    // eslint-disable-next-line no-console
    console.log(`[8.3-pg] alert_delivery=${JSON.stringify(rows.rows)}`)
  })

  it("kanał niedostępny ⇒ wiersz zostaje pending z zapisanym błędem (job ponowień 8.1), nie cisza", async () => {
    cartCompletionAlarmDeps.deliverDeps = {
      channels: [{ kind: "webhook", deliver: async () => { throw new Error("http_status_503") } }],
    }
    const delivery = await deliverCompensationFailureAlarm({
      scope,
      cartId: "cart_8_3_pg_down",
      marketId: "mkt_8_3",
      failureCode: "unreversed_authorization",
      detail: "kanal niedostepny",
      registryPersisted: true,
      logger: {},
    })
    expect(delivery?.status).toBe("failed")
    const r = await pool.query(
      `SELECT status, attempt_count, last_error FROM ${ALERT_DELIVERY_TABLE} WHERE dedup_key LIKE '%cart_8_3_pg_down%'`
    )
    expect(r.rows).toHaveLength(1)
    expect(r.rows[0].status).toBe("pending")
    expect(r.rows[0].attempt_count).toBe(1)
    expect(String(r.rows[0].last_error)).toContain("http_status_503")
  })
})
