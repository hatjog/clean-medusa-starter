/**
 * v1.17.0 Story 8.1 AC2 (AD-72, KU-72.3, NFR-4) — ponowienie zapisanego alarmu
 * i nazwane wyczerpanie. Ujście testowe: lokalny serwer HTTP kanału `webhook`
 * (najpierw odmowa 503, potem 2xx). Magazyn: atrapa `alert_delivery` w pamięci
 * TESTU interpretująca te same instrukcje SQL co produkcja (zapis/aktualizacja/
 * wybór należnych); deduplikacja w bazie jest dowodzona testem PG.
 */
import { afterAll, beforeAll, describe, expect, it } from "@jest/globals"
import { createServer, type Server } from "node:http"
import type { AddressInfo } from "node:net"

import {
  ALERT_CODE_DELIVERY_EXHAUSTED,
  ALERT_CODE_DURABLE_STORE_UNAVAILABLE,
  ALERT_OUTCOME_DELIVERED,
  alertKeyFromPayload,
  deliverAlertDurably,
  makeDurableDeliver,
  runAlertDeliveryRetry,
  type AlertStoreClient,
} from "../../lib/alert-delivery-durable"
import type { StructuredAlertPayload } from "../../lib/alert-emit"
import { runAlertDeliveryRetryJob } from "../alert-delivery-retry"

type Row = Record<string, any>

function fakeStore(): AlertStoreClient & { rows: Map<string, Row>; log: string[] } {
  const rows = new Map<string, Row>()
  const log: string[] = []
  return {
    rows,
    log,
    async query<T>(text: string, v: ReadonlyArray<unknown> = []) {
      const sql = text.trim()
      log.push(sql.split(/\s+/)[0])
      if (sql.startsWith("INSERT INTO alert_delivery")) {
        const dup = [...rows.values()].some(
          (r) => r.source === v[1] && r.market_key === v[2] && r.dedup_key === v[3] && r.alert_day === v[4]
        )
        if (dup) return { rows: [] as T[] }
        rows.set(String(v[0]), {
          alert_id: v[0], source: v[1], market_key: v[2], dedup_key: v[3], alert_day: v[4],
          payload: JSON.parse(String(v[7])), status: "pending", attempt_count: 0, max_attempts: v[8],
          next_attempt_at: v[9], outcome_code: null, delivered_via: null, last_error: null, attempts: [],
        })
        return { rows: [{ alert_id: v[0] }] as T[] }
      }
      if (sql.startsWith("UPDATE alert_delivery")) {
        const r = rows.get(String(v[0]))
        if (!r || r.status !== "pending") return { rows: [] as T[], rowCount: 0 }
        Object.assign(r, { status: v[1], attempt_count: v[2], next_attempt_at: v[3], outcome_code: v[4], delivered_via: v[5], last_error: v[6] })
        r.attempts.push(...JSON.parse(String(v[7])))
        return { rows: [] as T[], rowCount: 1 }
      }
      if (sql.startsWith("SELECT alert_id, payload")) {
        const due = [...rows.values()].filter((r) => r.status === "pending" && r.next_attempt_at <= String(v[0]))
        return { rows: due as T[] }
      }
      if (sql.startsWith("SELECT status")) return { rows: [{ status: rows.get(String(v[0]))?.status }] as T[] }
      if (/^(BEGIN|COMMIT|ROLLBACK)$/.test(sql)) return { rows: [] as T[] }
      throw new Error(`unexpected sql: ${sql.slice(0, 40)}`)
    },
  }
}

let server: Server
let url = ""
let accept = false
let hits = 0
beforeAll(async () => {
  server = createServer((req, res) => {
    req.resume()
    hits += 1
    res.statusCode = accept ? 204 : 503
    res.end()
  })
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", () => r()))
  url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/sink`
})
afterAll(async () => {
  await new Promise<void>((r) => server.close(() => r()))
})

const ALERT: StructuredAlertPayload = {
  severity: "ERROR",
  code: "RECOVERY_COMPENSATION_OVERDUE",
  message: "kompensacja po terminie",
  context: { failure_id: "mpcf_1", market_id: "mkt_a" },
}
const KEY = alertKeyFromPayload("compensation-failure-recovery-alarm", ALERT)

function envFor(max: number): NodeJS.ProcessEnv {
  return { GP_ALERT_CHANNELS: "webhook", GP_ALERT_WEBHOOK_URL: url, GP_ALERT_MAX_ATTEMPTS: String(max), GP_ALERT_RETRY_BASE_MS: "1000" }
}

describe("Story 8.1 AC2 — ponowienie i nazwane wyczerpanie (KU-72.3, NFR-4)", () => {
  it("KU-72.3: ujście niedostępne przy alarmie, dostępne przed wyczerpaniem → job dostarcza zapisany alarm", async () => {
    accept = false
    hits = 0
    const store = fakeStore()
    const emitted: StructuredAlertPayload[] = []
    const t0 = new Date("2026-11-28T10:00:00.000Z")
    const env = envFor(3)
    const first = await deliverAlertDurably(store, KEY, ALERT, { env, now: () => t0, emit: (p) => emitted.push(p) })
    expect(first.enqueued).toBe(true)
    expect(first.status).toBe("pending")
    // zapis PRZED wysłaniem: pierwsza instrukcja to INSERT, dopiero potem UPDATE wyniku próby
    expect(store.log.slice(0, 2)).toEqual(["INSERT", "UPDATE"])
    expect(hits).toBe(1)

    // przed terminem backoffu job nic nie bierze
    const early = await runAlertDeliveryRetry(store, { env, now: () => new Date(t0.getTime() + 500) })
    expect(early.picked).toBe(0)

    accept = true
    const later = await runAlertDeliveryRetry(store, { env, now: () => new Date(t0.getTime() + 1500), emit: (p) => emitted.push(p) })
    expect(later).toMatchObject({ picked: 1, delivered: 1, exhausted: 0 })
    const row = [...store.rows.values()][0]
    expect(row).toMatchObject({ status: "delivered", outcome_code: ALERT_OUTCOME_DELIVERED, delivered_via: "webhook", attempt_count: 2 })
    expect(row.attempts).toHaveLength(2)
    expect(hits).toBe(2)
  })

  it("NFR-4: wyczerpanie prób kończy się nazwanym wynikiem na wierszu i ERROR, nie ciszą", async () => {
    accept = false
    const store = fakeStore()
    const emitted: StructuredAlertPayload[] = []
    const t0 = new Date("2026-11-28T11:00:00.000Z")
    const env = envFor(2)
    await deliverAlertDurably(store, KEY, ALERT, { env, now: () => t0, emit: (p) => emitted.push(p) })
    const r = await runAlertDeliveryRetry(store, { env, now: () => new Date(t0.getTime() + 60_000), emit: (p) => emitted.push(p) })
    expect(r).toMatchObject({ picked: 1, exhausted: 1, delivered: 0 })
    const row = [...store.rows.values()][0]
    expect(row.status).toBe("exhausted")
    expect(row.outcome_code).toBe("EXHAUSTED:ALERT_CHANNEL_ALL_FAILED")
    expect(row.last_error).toContain("http_status_503")
    expect(row.last_error).not.toContain("127.0.0.1")
    expect(emitted.map((e) => e.code)).toContain(ALERT_CODE_DELIVERY_EXHAUSTED)
    // wiersz wyczerpany nie jest już brany przez job
    const after = await runAlertDeliveryRetry(store, { env, now: () => new Date(t0.getTime() + 3_600_000) })
    expect(after.picked).toBe(0)
  })

  it("ten sam klucz drugi raz w tym samym dniu nie wysyła ponownie (deduplikacja wiersza)", async () => {
    accept = true
    hits = 0
    const store = fakeStore()
    const env = envFor(3)
    const now = () => new Date("2026-11-28T12:00:00.000Z")
    const a = await deliverAlertDurably(store, KEY, ALERT, { env, now })
    const b = await deliverAlertDurably(store, KEY, ALERT, { env, now })
    expect(a.enqueued).toBe(true)
    expect(b).toMatchObject({ enqueued: false, status: "delivered" })
    expect(store.rows.size).toBe(1)
    expect(hits).toBe(1)
  })

  it("brak magazynu = nazwany ALERT_DURABLE_STORE_UNAVAILABLE i wysyłka bezpośrednia; job bez magazynu = ERROR", async () => {
    accept = true
    const emitted: StructuredAlertPayload[] = []
    const deliver = makeDurableDeliver(async () => null, (p) => alertKeyFromPayload("src", p), { emit: (p) => emitted.push(p) })
    const res = await deliver(ALERT, { env: envFor(3), emit: (p) => emitted.push(p) })
    expect(res.status).toBe("delivered")
    expect(emitted.map((e) => e.code)).toContain(ALERT_CODE_DURABLE_STORE_UNAVAILABLE)

    const jobEmitted: StructuredAlertPayload[] = []
    const job = await runAlertDeliveryRetryJob({} as never, { resolveStore: async () => null, emit: (p) => jobEmitted.push(p) })
    expect(job).toEqual({ failed: true, code: ALERT_CODE_DURABLE_STORE_UNAVAILABLE })
    expect(jobEmitted.map((e) => e.code)).toEqual([ALERT_CODE_DURABLE_STORE_UNAVAILABLE])
  })
})
