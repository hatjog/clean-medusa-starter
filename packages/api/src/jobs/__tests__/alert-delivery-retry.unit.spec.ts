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
  ALERT_CODE_DURABLE_RECORD_FAILED,
  ALERT_CODE_DURABLE_STORE_UNAVAILABLE,
  ALERT_OUTCOME_DELIVERED,
  claimLeaseMs,
  minClaimLeaseMs,
  enqueueAlert,
  alertKeyFromPayload,
  deliverAlertDurably,
  makeDurableDeliver,
  runAlertDeliveryRetry,
  type AlertStoreClient,
} from "../../lib/alert-delivery-durable"
import type { StructuredAlertPayload } from "../../lib/alert-emit"
import { hookedAlertStoreResolver } from "../../lib/alert-delivery-store"
import { marketContextStorage } from "../../lib/market-context"
import { runAlertDeliveryRetryJob } from "../alert-delivery-retry"
import { resolveAlertChannels } from "../../lib/alert-channel"

type Row = Record<string, any>

function fakeStore(failUpdate = false): AlertStoreClient & { rows: Map<string, Row>; log: string[] } {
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
        if (failUpdate) throw new Error("update_failed")
        if (!r || r.status !== "pending" || r.attempt_count !== v[8]) return { rows: [] as T[], rowCount: 0 }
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
    // Story 8.2 fix r2 (R-2): `delivered_via` tylko z odczytu odbiorcy — tu odbiór potwierdzony.
    const confirmReceipt = async (id: string) => ({ verdict: "PASS" as const, alert_id: id, delivered_via: "webhook" as const, receipt: { channel: "webhook" as const, alert_id: id, receiver_ref: "sink_0", read_at: t0.toISOString() } })
    const later = await runAlertDeliveryRetry(store, { env, now: () => new Date(t0.getTime() + 1500), emit: (p) => emitted.push(p), confirmReceipt })
    expect(later).toMatchObject({ picked: 1, delivered: 1, exhausted: 0 })
    const row = [...store.rows.values()][0]
    expect(row).toMatchObject({ status: "delivered", outcome_code: ALERT_OUTCOME_DELIVERED, delivered_via: "webhook", attempt_count: 2 })
    expect(row.attempts).toHaveLength(2)
    expect(hits).toBe(2)
  })

  it("Story 8.2 fix r2 (R-2): 2xx nadawcy BEZ odczytu odbiorcy ⇒ delivered_via NULL, outcome SENDER_ACCEPTED_UNCONFIRMED, nazwany alarm", async () => {
    accept = true
    hits = 0
    const store = fakeStore()
    const emitted: StructuredAlertPayload[] = []
    const t0 = new Date("2026-11-28T10:00:00.000Z")
    // env bez GP_ALERT_WEBHOOK_RECEIPT_URL: domyślne confirmAlertReceipt nie ma czytnika odbiorcy.
    const out = await deliverAlertDurably(store, KEY, ALERT, { env: envFor(3), now: () => t0, emit: (p) => emitted.push(p) })
    expect(hits).toBe(1)
    expect(out).toMatchObject({ status: "delivered", outcome_code: "SENDER_ACCEPTED_UNCONFIRMED:Z5_MISSING" })
    const row = [...store.rows.values()][0]
    expect(row).toMatchObject({ status: "delivered", delivered_via: null })
    expect(emitted.some((e) => e.code === "ALERT_RECEIPT_UNCONFIRMED")).toBe(true)

    // odbiorca odczytany, ale bez tego alarmu ⇒ FAIL odbioru, ERROR, wciąż bez delivered_via
    const store2 = fakeStore()
    const emitted2: StructuredAlertPayload[] = []
    const out2 = await deliverAlertDurably(store2, KEY, ALERT, {
      env: envFor(3), now: () => t0, emit: (p) => emitted2.push(p),
      confirmReceipt: async (id) => ({ verdict: "FAIL", alert_id: id, delivered_via: "", error_code: "ALERT_RECEIPT_NOT_FOUND", detail: "x" }),
    })
    expect(out2.enqueued && out2.outcome_code).toBe("SENDER_ACCEPTED_UNCONFIRMED:ALERT_RECEIPT_NOT_FOUND")
    expect([...store2.rows.values()][0]).toMatchObject({ delivered_via: null })
    expect(emitted2.find((e) => e.code === "ALERT_RECEIPT_UNCONFIRMED")?.severity).toBe("ERROR")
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

  it("fix r1 fail-closed: brak magazynu = nazwany ALERT_DURABLE_STORE_UNAVAILABLE i BRAK wysyłki; job bez magazynu = ERROR", async () => {
    accept = true
    hits = 0
    const emitted: StructuredAlertPayload[] = []
    const deliver = makeDurableDeliver(async () => null, (p) => alertKeyFromPayload("src", p), { emit: (p) => emitted.push(p) })
    const res = await deliver(ALERT, { env: envFor(3), emit: (p) => emitted.push(p) })
    expect(res).toEqual({ status: "failed", code: ALERT_CODE_DURABLE_STORE_UNAVAILABLE, attempts: [] })
    expect(hits).toBe(0)
    const named = emitted.find((e) => e.code === ALERT_CODE_DURABLE_STORE_UNAVAILABLE)
    expect(named?.context).toMatchObject({ alert_code: ALERT.code, alert_context: ALERT.context })

    // nieudany INSERT (np. odmowa hooka) też nie wysyła
    const insertFails = makeDurableDeliver(
      async () => ({ client: { query: async () => { throw new Error("GP_RLS_MARKET_CONTEXT_REQUIRED") } }, release: () => {} }),
      (p) => alertKeyFromPayload("src", p),
      { emit: () => {} }
    )
    expect((await insertFails(ALERT, { env: envFor(3), emit: () => {} })).status).toBe("failed")
    expect(hits).toBe(0)

    const jobEmitted: StructuredAlertPayload[] = []
    // fix r3 (codex F2): awaria magazynu w jobie idzie KANAŁEM bez wiersza (durable:false), nie tylko do emitera
    const jobSends: StructuredAlertPayload[] = []
    const job = await runAlertDeliveryRetryJob({} as never, {
      resolveStore: async () => null,
      emit: (p) => jobEmitted.push(p),
      deliver: async (a) => {
        jobSends.push(a)
        return { status: "delivered", attempts: [] } as never
      },
    })
    expect(job).toEqual({ failed: true, code: ALERT_CODE_DURABLE_STORE_UNAVAILABLE, reason: "store_unresolved", direct_send: "delivered" })
    expect(jobEmitted.map((e) => e.code)).toEqual([ALERT_CODE_DURABLE_STORE_UNAVAILABLE])
    expect(jobSends).toHaveLength(1)
    expect(jobSends[0]).toMatchObject({ code: ALERT_CODE_DURABLE_STORE_UNAVAILABLE, context: { durable: false, direct_send_reason: "store_unavailable_run_alarm" } })
  })

  it("fix r2: alarm przebiegu (RUN_FAILED) przy braku magazynu idzie kanałem bez wiersza, jawnie oznaczony; zwykły alarm fail-closed", async () => {
    accept = true
    hits = 0
    const emitted: StructuredAlertPayload[] = []
    const deliver = makeDurableDeliver(async () => null, (p) => alertKeyFromPayload("src", p), { emit: (p) => emitted.push(p) })
    const runAlarm: StructuredAlertPayload = { severity: "ERROR", code: "RECOVERY_COMPENSATION_ALARM_RUN_FAILED", message: "przebieg padl", context: { reason: "read_failed" } }
    const res = await deliver(runAlarm, { env: envFor(3), emit: (p) => emitted.push(p) })
    expect(hits).toBe(1)
    expect(res).toMatchObject({ status: "delivered", delivered_via: "webhook", durable: false, direct_send_reason: "store_unavailable_run_alarm" })
    expect(emitted.find((e) => e.code === ALERT_CODE_DURABLE_STORE_UNAVAILABLE)?.context).toMatchObject({ direct_send: true })
    // ten sam brak magazynu dla alarmu wiersza: brak wysyłki
    const rowAlarm = await deliver(ALERT, { env: envFor(3), emit: () => {} })
    expect(rowAlarm).toEqual({ status: "failed", code: ALERT_CODE_DURABLE_STORE_UNAVAILABLE, attempts: [] })
    expect(hits).toBe(1)
  })

  it("fix r2: dzierżawa nie może być krótsza niż timeout kanałów + margines (brak równoległej wysyłki)", async () => {
    const env = { ...envFor(3), GP_ALERT_CLAIM_LEASE_MS: "1", GP_ALERT_CHANNEL_TIMEOUT_MS: "5000" }
    expect(minClaimLeaseMs(env)).toBe(5000 * 2 + 30_000)
    expect(claimLeaseMs(env)).toBe(minClaimLeaseMs(env))
    expect(claimLeaseMs({ GP_ALERT_CLAIM_LEASE_MS: "600000" })).toBe(600_000)
    const store = fakeStore()
    const t0 = new Date("2026-11-28T17:00:00.000Z")
    let sends = 0
    let picked = -1
    await deliverAlertDurably(store, KEY, ALERT, {
      env,
      now: () => t0,
      emit: () => {},
      deliver: async () => {
        sends += 1
        // job ponowień w trakcie pierwszej próby, po upływie timeoutu kanału
        const r = await runAlertDeliveryRetry(store, { env, now: () => new Date(t0.getTime() + 5_001), emit: () => {}, deliver: async () => { sends += 1; return { status: "delivered", delivered_via: "webhook", attempts: [] } } })
        picked = r.picked
        return { status: "delivered", delivered_via: "webhook", attempts: [{ channel: "webhook", ok: true }] }
      },
    })
    expect(picked).toBe(0)
    expect(sends).toBe(1)
  })

  it("fix r2: nieudany zapis wyniku w jobie przerywa przebieg — dalsze wiersze NIE są wysyłane bez zapisu", async () => {
    const store = fakeStore()
    const env = envFor(5)
    const t0 = new Date("2026-11-28T18:00:00.000Z")
    for (const id of ["mpcf_a", "mpcf_b", "mpcf_c"]) {
      const a = { ...ALERT, context: { failure_id: id, market_id: "mkt_a" } }
      await enqueueAlert(store, alertKeyFromPayload("src", a), a, { env, now: () => t0 })
    }
    const realQuery = store.query.bind(store)
    store.query = (async (text: string, v?: ReadonlyArray<unknown>) => {
      if (text.trim().startsWith("UPDATE alert_delivery")) throw new Error("current transaction is aborted")
      return realQuery(text, v)
    }) as AlertStoreClient["query"]
    let sends = 0
    const r = await runAlertDeliveryRetry(store, {
      env,
      now: () => new Date(t0.getTime() + 400_000),
      emit: () => {},
      deliver: async () => { sends += 1; return { status: "delivered", delivered_via: "webhook", attempts: [] } },
    })
    expect(sends).toBe(1)
    expect(r.picked).toBe(3)
    expect(r.aborted).toMatchObject({ code: ALERT_CODE_DURABLE_RECORD_FAILED, not_attempted: 2 })
  })

  it("fix r1: zdeduplikowany alarm (wiersz delivered) wraca jako `deduplicated`, nie failed/ALERT_CHANNEL_ALL_FAILED", async () => {
    accept = true
    hits = 0
    const store = fakeStore()
    const env = envFor(3)
    const now = () => new Date("2026-11-28T13:00:00.000Z")
    const deliver = makeDurableDeliver(async () => ({ client: store, release: () => {} }), (p) => alertKeyFromPayload("src", p), { env, now, emit: () => {} })
    const first = await deliver(ALERT, { env, emit: () => {} })
    const second = await deliver(ALERT, { env, emit: () => {} })
    expect(first.status).toBe("delivered")
    expect(second).toMatchObject({ status: "deduplicated", row_status: "delivered", attempts: [] })
    expect((second as { code?: string }).code).toBeUndefined()
    expect(hits).toBe(1)
  })

  it("fix r1 wyścig producent–job: wiersz w trakcie pierwszej próby nie jest należny dla joba (dzierżawa)", async () => {
    const store = fakeStore()
    const env = { ...envFor(3), GP_ALERT_CLAIM_LEASE_MS: "300000" }
    const t0 = new Date("2026-11-28T14:00:00.000Z")
    let jobPickedDuringSend = -1
    let sends = 0
    const out = await deliverAlertDurably(store, KEY, ALERT, {
      env,
      now: () => t0,
      emit: () => {},
      deliver: async () => {
        sends += 1
        // job ponowień biegnie DOKŁADNIE w trakcie pierwszej próby (nawet 10 s później)
        const r = await runAlertDeliveryRetry(store, { env, now: () => new Date(t0.getTime() + 10_000), deliver: async () => { sends += 1; return { status: "delivered", delivered_via: "webhook", attempts: [] } } })
        jobPickedDuringSend = r.picked
        return { status: "delivered", delivered_via: "webhook", attempts: [{ channel: "webhook", ok: true }] }
      },
    })
    expect(jobPickedDuringSend).toBe(0)
    expect(sends).toBe(1)
    expect(out).toMatchObject({ enqueued: true, status: "delivered" })
    expect([...store.rows.values()][0].attempt_count).toBe(1)
  })

  it("fix r1: proces padł po INSERT — wiersz należny dla joba po upływie dzierżawy (nie zgubiony)", async () => {
    const store = fakeStore()
    const env = { ...envFor(3), GP_ALERT_CLAIM_LEASE_MS: "300000" }
    const t0 = new Date("2026-11-28T15:00:00.000Z")
    await enqueueAlert(store, KEY, ALERT, { env, now: () => t0 })
    expect((await runAlertDeliveryRetry(store, { env, now: () => new Date(t0.getTime() + 299_000), deliver: async () => ({ status: "delivered", delivered_via: "webhook", attempts: [] }) })).picked).toBe(0)
    const r = await runAlertDeliveryRetry(store, { env, now: () => new Date(t0.getTime() + 301_000), deliver: async () => ({ status: "delivered", delivered_via: "webhook", attempts: [] }) })
    expect(r).toMatchObject({ picked: 1, delivered: 1 })
  })

  it("fix r1: błąd zapisu wyniku po udanej wysyłce = ALERT_DURABLE_RECORD_FAILED, bez drugiej wysyłki", async () => {
    const store = fakeStore(true)
    const emitted: StructuredAlertPayload[] = []
    let sends = 0
    const deliver = makeDurableDeliver(async () => ({ client: store, release: () => {} }), (p) => alertKeyFromPayload("src", p), {
      now: () => new Date("2026-11-28T16:00:00.000Z"),
      deliver: async () => {
        sends += 1
        return { status: "delivered", delivered_via: "webhook", attempts: [{ channel: "webhook", ok: true }] }
      },
      // Story 8.2 fix r2: odbiór potwierdzony — test mierzy wyłącznie błąd zapisu wyniku.
      confirmReceipt: async (id) => ({ verdict: "PASS", alert_id: id, delivered_via: "webhook", receipt: { channel: "webhook", alert_id: id, receiver_ref: "r", read_at: "2026-11-28T16:00:00.000Z" } }),
    })
    const res = await deliver(ALERT, { env: envFor(3), emit: (p) => emitted.push(p) })
    expect(sends).toBe(1)
    expect(res.status).toBe("delivered")
    expect(emitted.map((e) => e.code)).toEqual([ALERT_CODE_DURABLE_RECORD_FAILED])
  })

  it("fix r1 AD-21: job pod hookiem — połączenie brane w kontekście rynku-kotwicy; bez deklaracji = nazwana odmowa", async () => {
    const prev = process.env.GP_INSTANCE_ID
    process.env.GP_INSTANCE_ID = "gp-test"
    try {
      const store = fakeStore()
      const acquiredUnder: Array<string | undefined> = []
      // atrapa hookowanego Knexa: acquire bez market_id = odmowa (jak rls-pool-hook.ts)
      const container = {
        resolve: (key: string) => {
          if (key !== "__pg_connection__") throw new Error("not registered")
          return {
            client: {
              acquireConnection: async () => {
                const m = marketContextStorage.getStore()?.market_id
                acquiredUnder.push(m)
                if (!m) throw new Error("GP_RLS_MARKET_CONTEXT_REQUIRED")
                return store
              },
              releaseConnection: async () => undefined,
            },
          }
        },
      }
      const ok = await runAlertDeliveryRetryJob(container as never, { env: { GP_ALERT_DELIVERY_MARKETS: "bonbeauty,bongarden" }, emit: () => {} })
      expect(ok).toMatchObject({ picked: 0 })
      expect(acquiredUnder).toEqual(["bonbeauty"])

      const emitted: StructuredAlertPayload[] = []
      const denied = await runAlertDeliveryRetryJob(container as never, { env: {}, emit: (p) => emitted.push(p) })
      // fix r3: bez kanału w env wysyłka bezpośrednia jest próbowana i nazwana (direct_send), nie pomijana
      expect(denied).toEqual({ failed: true, code: ALERT_CODE_DURABLE_STORE_UNAVAILABLE, reason: "market_context_denied:markets_not_declared", direct_send: "failed" })
      expect(emitted.map((e) => e.code)).toEqual([ALERT_CODE_DURABLE_STORE_UNAVAILABLE, "ALERT_CHANNEL_NOT_CONFIGURED"])

      // producent w kontekście rynku: resolver używa BIEŻĄCEGO rynku
      const resolve = hookedAlertStoreResolver(container as never, { origin: { surface: "job", name: "t" }, env: {} })
      await marketContextStorage.run({ market_id: "bongarden", instance_id: "gp-test" }, () => resolve())
      expect(acquiredUnder.at(-1)).toBe("bongarden")
    } finally {
      if (prev === undefined) delete process.env.GP_INSTANCE_ID
      else process.env.GP_INSTANCE_ID = prev
    }
  })
})

describe("Story 8.1 fix r3 (codex F3) — dzierżawa liczona z efektywnej listy kanałów", () => {
  it("kanał zadeklarowany wielokrotnie liczy się raz (nazwany błąd konfiguracji), więc próba ≤ dzierżawa", () => {
    const env = { GP_ALERT_CHANNELS: "webhook,webhook,webhook", GP_ALERT_WEBHOOK_URL: "http://127.0.0.1:9/x" }
    const r = resolveAlertChannels(env)
    expect(r.channels).toHaveLength(1)
    expect(r.config_errors).toEqual([
      { channel: "webhook", error: "duplicate_channel" },
      { channel: "webhook", error: "duplicate_channel" },
    ])
  })
})
