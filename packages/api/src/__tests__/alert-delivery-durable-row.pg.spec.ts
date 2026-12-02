/**
 * v1.17.0 Story 8.1 AC1 (FR-28 T1, AD-72, KU-72.4) — trwały wiersz alarmu
 * zapisany PRZED wysłaniem i deduplikacja unikalnym kluczem W BAZIE.
 *
 * Profil: `pnpm run test:integration:story-8-1-alert-delivery-pg`
 * Baza: wyłącznie `*_test` stacka gp-test (55432); odmowa startu na innej.
 * Dwa „procesy” = dwie ROZŁĄCZNE pule `pg` (osobne połączenia, brak wspólnej pamięci).
 */
import { afterAll, beforeAll, describe, expect, it } from "@jest/globals"
import { Pool } from "pg"

import {
  ALERT_DELIVERY_TABLE,
  Migration20261128090000AlertDeliveryDurableRow,
} from "../migrations/Migration20261128090000AlertDeliveryDurableRow"
import {
  alertKeyFromPayload,
  deliverAlertDurably,
  enqueueAlert,
  makeDurableDeliver,
  runAlertDeliveryRetry,
  type AlertStoreClient,
} from "../lib/alert-delivery-durable"
import type { AlertDeliveryResult } from "../lib/alert-channel"
import type { StructuredAlertPayload } from "../lib/alert-emit"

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

const ALERT: StructuredAlertPayload = {
  severity: "ERROR",
  code: "RECOVERY_COMPENSATION_OVERDUE",
  message: "kompensacja po terminie (8.1 PG)",
  context: { failure_id: "mpcf_8_1", market_id: "mkt_8_1_a" },
}
const SOURCE = "compensation-failure-recovery-alarm"
const KEY = alertKeyFromPayload(SOURCE, ALERT)
const NOW = () => new Date("2026-11-28T09:00:00.000Z")
const delivered: AlertDeliveryResult = { status: "delivered", delivered_via: "webhook", attempts: [{ channel: "webhook", ok: true }] }
const failed: AlertDeliveryResult = { status: "failed", code: "ALERT_CHANNEL_ALL_FAILED", attempts: [{ channel: "webhook", ok: false, error: "http_status_503" }] }

if (!enabled) {
  describe("Story 8.1 — trwały wiersz alarmu (PG)", () => {
    it("NOT_RUN: wymaga GP_RUN_MIGRATION_INTEGRATION=1 i DATABASE_URL (*_test)", () => {
      console.warn("[NOT_RUN] Story 8.1 PG: ustaw GP_RUN_MIGRATION_INTEGRATION=1 i DATABASE_URL")
    })
  })
}

const describeOrNotRun = enabled ? describe : describe.skip

describeOrNotRun("Story 8.1 — trwały wiersz alarmu (PG)", () => {
  let procA: Pool
  let procB: Pool
  const a: AlertStoreClient = { query: (t, v) => procA.query(t, v as unknown[]) as never }
  const b: AlertStoreClient = { query: (t, v) => procB.query(t, v as unknown[]) as never }

  async function count(): Promise<number> {
    const r = await procB.query(`SELECT count(*)::int AS n FROM ${ALERT_DELIVERY_TABLE}`)
    return r.rows[0].n
  }

  beforeAll(async () => {
    procA = new Pool({ connectionString: process.env.DATABASE_URL, max: 2 })
    procB = new Pool({ connectionString: process.env.DATABASE_URL, max: 2 })
    const db = await procA.query<{ name: string }>("SELECT current_database() AS name")
    // fix r1 (LOW): suita robi DROP/CREATE `alert_delivery` — wyłącznie na bazie profilu PG
    // (`*_pg_test`) albo bazie story (`gp_story_*_test`), nigdy na bazie żywego stacka
    // (`gp_mercur_test`), gdzie tabela należy do działającego backendu.
    if (!/(_pg_test|^gp_story_[a-z0-9_]+_test)$/.test(db.rows[0]?.name ?? "")) {
      throw new Error(`Story 8.1 PG: odmowa startu na bazie ${db.rows[0]?.name} (wymagana *_pg_test albo gp_story_*_test)`)
    }
    for (const sql of await collectSql("down")) await procA.query(sql)
    for (const sql of await collectSql("up")) await procA.query(sql)
  })

  afterAll(async () => {
    if (procA) for (const sql of await collectSql("down")) await procA.query(sql)
    await procA?.end()
    await procB?.end()
  })

  it("KU-72.4: ten sam klucz z dwóch procesów równolegle → jeden wiersz alarmu", async () => {
    await procA.query(`TRUNCATE ${ALERT_DELIVERY_TABLE}`)
    const results = await Promise.all(
      Array.from({ length: 8 }, (_, i) => enqueueAlert(i % 2 === 0 ? a : b, KEY, ALERT, { now: NOW }))
    )
    expect(results.filter((r) => r.enqueued)).toHaveLength(1)
    expect(new Set(results.map((r) => r.alert_id)).size).toBe(1)
    expect(await count()).toBe(1)
  })

  it("KU-72.4: deduplikacja jest w BAZIE — bezpośredni INSERT duplikatu klucza dostaje 23505", async () => {
    await procA.query(`TRUNCATE ${ALERT_DELIVERY_TABLE}`)
    await enqueueAlert(a, KEY, ALERT, { now: NOW })
    await expect(
      procB.query(
        `INSERT INTO ${ALERT_DELIVERY_TABLE} (alert_id, source, market_key, dedup_key, alert_day, alert_code, severity, payload, max_attempts)
         VALUES ('alrt_other', $1, $2, $3, $4::date, 'X', 'ERROR', '{}'::jsonb, 3)`,
        [KEY.source, KEY.market_id, KEY.dedup_key, "2026-11-28"]
      )
    ).rejects.toMatchObject({ code: "23505" })
    // inny dzień = nowy wiersz (klucz zawiera dzień)
    const next = await enqueueAlert(b, KEY, ALERT, { now: () => new Date("2026-11-29T09:00:00.000Z") })
    expect(next.enqueued).toBe(true)
    expect(await count()).toBe(2)
  })

  it("AC1: wiersz jest zapisany TRWALE przed wysłaniem (widoczny z drugiego procesu w chwili wysyłki)", async () => {
    await procA.query(`TRUNCATE ${ALERT_DELIVERY_TABLE}`)
    let seenAtSend: Array<{ status: string; attempt_count: number }> = []
    const outcome = await deliverAlertDurably(a, KEY, ALERT, {
      now: NOW,
      deliver: async () => {
        seenAtSend = (await procB.query(`SELECT status, attempt_count FROM ${ALERT_DELIVERY_TABLE}`)).rows
        return delivered
      },
      // Story 8.2 fix r2 (R-2): `delivered_via` zapisywane tylko z odczytu odbiorcy.
      confirmReceipt: async (id) => ({ verdict: "PASS", alert_id: id, delivered_via: "webhook", receipt: { channel: "webhook", alert_id: id, receiver_ref: "sink_0", read_at: "2026-11-28T09:00:00.000Z" } }),
    })
    expect(seenAtSend).toEqual([{ status: "pending", attempt_count: 0 }])
    expect(outcome).toMatchObject({ enqueued: true, status: "delivered", outcome_code: "DELIVERED" })
    const row = (await procB.query(`SELECT status, outcome_code, delivered_via, attempt_count FROM ${ALERT_DELIVERY_TABLE}`)).rows[0]
    expect(row).toEqual({ status: "delivered", outcome_code: "DELIVERED", delivered_via: "webhook", attempt_count: 1 })
  })

  it("producent przez makeDurableDeliver z dwóch procesów: jedna wysyłka, jeden wiersz", async () => {
    await procA.query(`TRUNCATE ${ALERT_DELIVERY_TABLE}`)
    let sends = 0
    const deliver = async () => {
      sends += 1
      return delivered
    }
    const keyOf = (p: StructuredAlertPayload) => alertKeyFromPayload(SOURCE, p)
    const pA = makeDurableDeliver(async () => ({ client: a, release: () => {} }), keyOf, { now: NOW, deliver })
    const pB = makeDurableDeliver(async () => ({ client: b, release: () => {} }), keyOf, { now: NOW, deliver })
    const outcomes = await Promise.all([pA(ALERT), pB(ALERT)])
    expect(outcomes.find((o) => o.status === "delivered")).toMatchObject({ durable: { dedup_key: keyOf(ALERT).dedup_key } })
    expect(sends).toBe(1)
    expect(await count()).toBe(1)
  })

  it("AC2 na PG: job ponowień bierze wiersz pending po terminie i zapisuje wyczerpanie z nazwą", async () => {
    await procA.query(`TRUNCATE ${ALERT_DELIVERY_TABLE}`)
    const env = { GP_ALERT_MAX_ATTEMPTS: "2", GP_ALERT_RETRY_BASE_MS: "1000" }
    await deliverAlertDurably(a, KEY, ALERT, { env, now: NOW, deliver: async () => failed })
    const pool = await procA.connect()
    try {
      const r = await runAlertDeliveryRetry(
        { query: (t, v) => pool.query(t, v as unknown[]) as never },
        { env, now: () => new Date(NOW().getTime() + 5000), deliver: async () => failed, emit: () => {} }
      )
      expect(r).toMatchObject({ picked: 1, exhausted: 1 })
    } finally {
      pool.release()
    }
    const row = (await procB.query(`SELECT status, outcome_code, attempt_count, jsonb_array_length(attempts) AS n FROM ${ALERT_DELIVERY_TABLE}`)).rows[0]
    expect(row).toEqual({ status: "exhausted", outcome_code: "EXHAUSTED:ALERT_CHANNEL_ALL_FAILED", attempt_count: 2, n: 2 })
    await expect(
      procB.query(`UPDATE ${ALERT_DELIVERY_TABLE} SET status = 'exhausted', outcome_code = NULL`)
    ).rejects.toMatchObject({ code: "23514" })
  })

  it("fix r1 wyścig producent–job na PG: wiersz w trakcie pierwszej próby nie jest należny (dzierżawa), jedna wysyłka", async () => {
    await procA.query(`TRUNCATE ${ALERT_DELIVERY_TABLE}`)
    let sends = 0
    let pickedDuringSend = -1
    const outcome = await deliverAlertDurably(a, KEY, ALERT, {
      now: NOW,
      deliver: async () => {
        sends += 1
        const pool = await procB.connect()
        try {
          const r = await runAlertDeliveryRetry(
            { query: (t, v) => pool.query(t, v as unknown[]) as never },
            { now: () => new Date(NOW().getTime() + 10_000), deliver: async () => { sends += 1; return delivered }, emit: () => {} }
          )
          pickedDuringSend = r.picked
        } finally {
          pool.release()
        }
        return delivered
      },
    })
    expect(pickedDuringSend).toBe(0)
    expect(sends).toBe(1)
    expect(outcome).toMatchObject({ enqueued: true, status: "delivered" })
    const row = (await procB.query(`SELECT status, attempt_count FROM ${ALERT_DELIVERY_TABLE}`)).rows[0]
    expect(row).toEqual({ status: "delivered", attempt_count: 1 })
  })

  it("fix r1 na PG: zdeduplikowany alarm z wierszem delivered wraca jako `deduplicated`, nie failed", async () => {
    await procA.query(`TRUNCATE ${ALERT_DELIVERY_TABLE}`)
    const keyOf = (p: StructuredAlertPayload) => alertKeyFromPayload(SOURCE, p)
    const d = makeDurableDeliver(async () => ({ client: a, release: () => {} }), keyOf, { now: NOW, deliver: async () => delivered, emit: () => {} })
    expect((await d(ALERT)).status).toBe("delivered")
    expect(await d(ALERT)).toMatchObject({ status: "deduplicated", row_status: "delivered" })
  })
})
