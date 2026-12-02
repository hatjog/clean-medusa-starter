/**
 * v1.17.0 Story 8.2 (FR-28 T1, AD-72, DW-15-345) — odbiór alarmu odczytany z
 * odbiornika. AC1: sonda braku Z-5 / 401/403 = NEEDS-LIVE-RUN (nigdy PASS);
 * AC2: 2xx nadawcy bez odczytu odbiorcy nie jest `delivered`, korelacja po
 * `alert_id`; AC3 (KU-72.1): zły DSN/URL = FAIL z pustym `delivered_via` i
 * nazwanym kodem. Realny kanał (Z-5) = NEEDS-LIVE-RUN — tu lokalny odbiornik HTTP.
 */
import { afterAll, beforeAll, describe, expect, it } from "@jest/globals"
import { createServer, type Server } from "node:http"
import type { AddressInfo } from "node:net"

import { deliverAlert, sentryEventIdFor } from "../lib/alert-channel"
import {
  confirmAlertReceipt,
  formatReceiptEvidence,
  probeZ5,
  readReceipt,
  redactUri,
  RECEIPT_NOT_FOUND,
  RECEIPT_UNCORRELATED,
  RECEIVER_INVALID,
  RECEIVER_UNAUTHORIZED,
  Z5_MISSING,
} from "../lib/alert-channel-receipt"
import type { StructuredAlertPayload } from "../lib/alert-emit"
import { deliveredViaByPopulation } from "../jobs/recovery-population-alarm"

const ALERT: StructuredAlertPayload = {
  severity: "ERROR",
  code: "COMPENSATION_FAILURE_OVERDUE",
  message: "wiersz po terminie",
  context: { failure_id: "cf_1", market_id: "bonbeauty" },
}
const ALERT_ID = "alert_8_2_a"
const NOW = () => new Date("2026-12-01T12:00:00.000Z")
const noEmit = () => undefined

describe("Story 8.2 r3 — timeout obejmuje nagłówki i ciało odbioru", () => {
  it("zachowuje wszystkie wpisy odbioru alarmu do pomiaru KU-72.4", async () => {
    const result = await readReceipt("webhook", ALERT_ID, {
      env: webhookEnv(), fetch: async () => ({ status: 200, json: async () => ({ entries: [
        { id: "sink_1", alert_id: ALERT_ID }, { id: "sink_2", alert_id: ALERT_ID }, { id: "foreign", alert_id: "other" },
      ] }) }),
    })
    expect(result).toMatchObject({ ok: true, receipt: { receiver_refs: ["sink_1", "sink_2"] } })
  })

  it.each(["late", "hung"])("ciało %s ⇒ nazwany FAIL i przerwanie żądania", async (mode) => {
    let signal: AbortSignal | undefined
    const result = await Promise.race([
      confirmAlertReceipt(ALERT_ID,
        { status: "delivered", delivered_via: "webhook", attempts: [] }, {
          env: webhookEnv({ GP_ALERT_CHANNEL_TIMEOUT_MS: "25", GP_ALERT_RECEIPT_READ_ATTEMPTS: "1" }),
          fetch: async (_url, init) => {
            signal = (init as { signal?: AbortSignal }).signal
            return { status: 200, json: async () => {
              if (mode === "hung") return new Promise<unknown>(() => undefined)
              await new Promise<void>((resolve) => setTimeout(resolve, 150))
              return { entries: [{ id: "late", alert_id: ALERT_ID }] }
            } }
          },
        }),
      new Promise<"hung">((resolve) => setTimeout(() => resolve("hung"), 500)),
    ])
    expect(result).toMatchObject({ verdict: "FAIL", delivered_via: "", error_code: "ALERT_RECEIVER_UNREACHABLE" })
    expect(signal?.aborted).toBe(true)
  })
})

// Lokalny odbiornik: zapisuje POST-y (ujście) i wystawia log ujścia (GET /sink?alert_id=).
type Sink = { path: string; body: Record<string, unknown> }
const sink: Sink[] = []
let mode: { sinkReadStatus: number; dropSink: boolean; sentryStatus: number } = { sinkReadStatus: 200, dropSink: false, sentryStatus: 200 }
let server: Server
let base = ""

beforeAll(async () => {
  server = createServer((req, res) => {
    let raw = ""
    req.on("data", (c) => (raw += c))
    req.on("end", () => {
      const url = new URL(req.url ?? "/", "http://x")
      if (req.method === "POST") {
        if (url.pathname === "/hook-401") {
          res.statusCode = 401
          return res.end()
        }
        if (!mode.dropSink) sink.push({ path: url.pathname, body: JSON.parse(raw || "{}") })
        res.statusCode = 200
        return res.end("{}")
      }
      if (url.pathname === "/sink") {
        res.statusCode = mode.sinkReadStatus
        const id = url.searchParams.get("alert_id")
        const entries = sink
          .filter((s) => s.path === "/hook")
          .map((s, i) => ({ id: `sink_${i}`, alert_id: s.body.alert_id }))
          .filter((e) => e.alert_id === id)
        return res.end(JSON.stringify({ entries }))
      }
      const m = url.pathname.match(/^\/api\/0\/projects\/gp-org\/42\/events\/([0-9a-f]{32})\/$/)
      if (m) {
        const hit = sink.find((s) => s.path === "/api/42/store/" && s.body.event_id === m[1])
        if (mode.sentryStatus !== 200) {
          res.statusCode = mode.sentryStatus
          return res.end()
        }
        if (!hit) {
          res.statusCode = 404
          return res.end()
        }
        res.statusCode = 200
        const tags = Object.entries(hit.body.tags as Record<string, string>).map(([key, value]) => ({ key, value }))
        return res.end(JSON.stringify({ eventID: m[1], tags }))
      }
      res.statusCode = 404
      res.end()
    })
  })
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", () => r()))
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
})
afterAll(async () => {
  await new Promise<void>((r) => server.close(() => r()))
})

function webhookEnv(extra: Record<string, string> = {}): NodeJS.ProcessEnv {
  return {
    GP_ALERT_CHANNELS: "webhook",
    GP_ALERT_WEBHOOK_URL: `${base}/hook`,
    GP_ALERT_WEBHOOK_RECEIPT_URL: `${base}/sink`,
    GP_ALERT_RECEIPT_READ_DELAY_MS: "1",
    ...extra,
  }
}

describe("Story 8.2 AC1 — sonda braku Z-5", () => {
  it("brak GP_ALERT_SENTRY_DSN/GP_ALERT_WEBHOOK_URL ⇒ NEEDS-LIVE-RUN z surowym wyjściem i datą, nigdy PASS", async () => {
    const probe = probeZ5({ env: {}, now: NOW })
    expect(probe.status).toBe("NEEDS-LIVE-RUN")
    expect(probe.raw).toContain("probed_at=2026-12-01T12:00:00.000Z")
    expect(probe.raw).toContain("result=NEEDS-LIVE-RUN")
    const delivery = await deliverAlert(ALERT, { env: {}, emit: noEmit })
    const v = await confirmAlertReceipt(ALERT_ID, delivery, { env: {}, now: NOW })
    expect(v.verdict).toBe("NEEDS-LIVE-RUN")
    expect(v).toMatchObject({ reason: Z5_MISSING, delivered_via: "" })
  })

  it("kanał zadeklarowany bez DSN ⇒ NEEDS-LIVE-RUN (nie PASS, nie FAIL)", async () => {
    const env = { GP_ALERT_CHANNELS: "sentry" }
    const delivery = await deliverAlert(ALERT, { env, emit: noEmit })
    const v = await confirmAlertReceipt(ALERT_ID, delivery, { env, now: NOW })
    expect(v.verdict).toBe("NEEDS-LIVE-RUN")
  })

  it("odbiornik odpowiada 401 ⇒ NEEDS-LIVE-RUN", async () => {
    const env = webhookEnv({ GP_ALERT_WEBHOOK_URL: `${base}/hook-401` })
    const delivery = await deliverAlert(ALERT, { env, emit: noEmit, correlation_id: ALERT_ID })
    const v = await confirmAlertReceipt(ALERT_ID, delivery, { env, now: NOW })
    expect(v).toMatchObject({ verdict: "NEEDS-LIVE-RUN", reason: RECEIVER_UNAUTHORIZED, delivered_via: "" })
  })

  it("odczyt odbiorcy odpowiada 403 ⇒ NEEDS-LIVE-RUN", async () => {
    mode = { ...mode, sinkReadStatus: 403 }
    try {
      const env = webhookEnv()
      const delivery = await deliverAlert(ALERT, { env, emit: noEmit, correlation_id: "alert_403" })
      expect(delivery.status).toBe("delivered")
      const v = await confirmAlertReceipt("alert_403", delivery, { env, now: NOW })
      expect(v).toMatchObject({ verdict: "NEEDS-LIVE-RUN", reason: RECEIVER_UNAUTHORIZED })
    } finally {
      mode = { ...mode, sinkReadStatus: 200 }
    }
  })

  it("surowe wyjście sondy nie zawiera klucza DSN ani tokenu (NFR-10)", () => {
    const probe = probeZ5({
      env: { GP_ALERT_CHANNELS: "sentry", GP_ALERT_SENTRY_DSN: "https://secretkey@o1.ingest.example/42", GP_ALERT_SENTRY_API_TOKEN: "tok_secret", GP_ALERT_SENTRY_ORG: "gp-org", GP_ALERT_SENTRY_API_URL: "https://sentry.example" },
      now: NOW,
    })
    expect(probe.status).toBe("READY")
    expect(probe.raw.join("\n")).not.toMatch(/secretkey|tok_secret/)
  })
})

describe("Story 8.2 AC2 — odbiór odczytany z odbiornika, korelacja po alert_id", () => {
  it("webhook: 2xx nadawcy + wpis logu ujścia z tym alert_id ⇒ PASS z delivered_via=webhook", async () => {
    const env = webhookEnv()
    const delivery = await deliverAlert(ALERT, { env, emit: noEmit, correlation_id: ALERT_ID })
    const v = await confirmAlertReceipt(ALERT_ID, delivery, { env, now: NOW })
    expect(v).toMatchObject({ verdict: "PASS", delivered_via: "webhook", receipt: { alert_id: ALERT_ID, channel: "webhook" } })
  })

  it("webhook: 2xx nadawcy, ale ujście nic nie odebrało ⇒ nie delivered (FAIL ALERT_RECEIPT_NOT_FOUND)", async () => {
    mode = { ...mode, dropSink: true }
    try {
      const env = webhookEnv()
      const delivery = await deliverAlert(ALERT, { env, emit: noEmit, correlation_id: "alert_dropped" })
      expect(delivery.status).toBe("delivered") // nadawca widzi 2xx
      const v = await confirmAlertReceipt("alert_dropped", delivery, { env, now: NOW })
      expect(v).toMatchObject({ verdict: "FAIL", delivered_via: "", error_code: RECEIPT_NOT_FOUND })
    } finally {
      mode = { ...mode, dropSink: false }
    }
  })

  it("odbiór innego alarmu nie koreluje (log ujścia bez tego alert_id) ⇒ FAIL", async () => {
    const env = webhookEnv()
    const delivery = await deliverAlert(ALERT, { env, emit: noEmit, correlation_id: "alert_x" })
    const v = await confirmAlertReceipt("alert_other", delivery, { env, now: NOW })
    expect(v.verdict).toBe("FAIL")
    expect(v.delivered_via).toBe("")
  })

  it("sentry: event_id z alert_id, odczyt z API z tagiem alert_id ⇒ PASS delivered_via=sentry", async () => {
    const env = {
      GP_ALERT_CHANNELS: "sentry",
      GP_ALERT_SENTRY_DSN: base.replace("http://", "http://pubkey@") + "/42",
      GP_ALERT_SENTRY_API_TOKEN: "tok",
      GP_ALERT_SENTRY_ORG: "gp-org",
      // fix r2 (R-3): web API Sentry osobno od hosta DSN (ingest).
      GP_ALERT_SENTRY_API_URL: base,
      GP_ALERT_RECEIPT_READ_DELAY_MS: "1",
    }
    const delivery = await deliverAlert(ALERT, { env, emit: noEmit, correlation_id: "alert_s1" })
    const v = await confirmAlertReceipt("alert_s1", delivery, { env, now: NOW })
    expect(v).toMatchObject({ verdict: "PASS", delivered_via: "sentry", receipt: { receiver_ref: sentryEventIdFor("alert_s1") } })
    const vOther = await confirmAlertReceipt("alert_s2", delivery, { env, now: NOW })
    expect(vOther).toMatchObject({ verdict: "FAIL", error_code: RECEIPT_NOT_FOUND })
  })

  it("odpowiedź odbiorcy bez tagu alert_id ⇒ ALERT_RECEIPT_UNCORRELATED", async () => {
    const env = webhookEnv()
    const fetchStub = async () => ({ status: 200, json: async () => ({ entries: [{ id: "e1", alert_id: "someone_else" }] }) })
    const delivery = { status: "delivered" as const, delivered_via: "webhook" as const, attempts: [{ channel: "webhook" as const, ok: true as const }] }
    const v = await confirmAlertReceipt(ALERT_ID, delivery, { env, now: NOW, fetch: fetchStub })
    expect(v).toMatchObject({ verdict: "FAIL", error_code: RECEIPT_UNCORRELATED })
  })
})

describe("Story 8.2 AC3 — nieważny odbiornik (KU-72.1)", () => {
  it("zły DSN ⇒ FAIL z pustym delivered_via i nazwanym kodem ALERT_RECEIVER_INVALID", async () => {
    const env = { GP_ALERT_CHANNELS: "sentry", GP_ALERT_SENTRY_DSN: "not-a-dsn", GP_ALERT_SENTRY_API_TOKEN: "tok", GP_ALERT_SENTRY_ORG: "gp-org" }
    const delivery = await deliverAlert(ALERT, { env, emit: noEmit, correlation_id: ALERT_ID })
    const v = await confirmAlertReceipt(ALERT_ID, delivery, { env, now: NOW })
    expect(v).toMatchObject({ verdict: "FAIL", delivered_via: "", error_code: RECEIVER_INVALID })
    expect(formatReceiptEvidence(v)).toMatch(/^verdict=FAIL\n/)
  })

  it("zły URL webhooka (odbiornik nieosiągalny) ⇒ FAIL z nazwanym kodem, nie cisza", async () => {
    const env = webhookEnv({ GP_ALERT_WEBHOOK_URL: "http://127.0.0.1:1/hook" })
    const delivery = await deliverAlert(ALERT, { env, emit: noEmit, correlation_id: ALERT_ID })
    const v = await confirmAlertReceipt(ALERT_ID, delivery, { env, now: NOW })
    expect(v.verdict).toBe("FAIL")
    expect(v.delivered_via).toBe("")
    expect((v as { error_code: string }).error_code).toMatch(/^ALERT_RECEIVER_/)
  })
})

describe("Story 8.2 AC4 — delivered_via per populacja", () => {
  it("każda populacja ma delivered_via albo jawnie pusty kanał z nazwanym statusem", () => {
    const rows = deliveredViaByPopulation({
      evaluated: true,
      markets: ["bonbeauty"],
      outcomes: [
        { population_type: "compensation_failure" as never, market_id: "bonbeauty", evaluated: true, overdue_count: 1, alarm: null, delivery: { status: "delivered", delivered_via: "webhook", attempts: [], receipt: { verdict: "PASS", alert_id: "alrt_1", delivered_via: "webhook" } } as never },
        // fix r2 (R-2/R-6): 2xx nadawcy BEZ odczytu odbiorcy ⇒ pusty kanał.
        { population_type: "dlq_entry" as never, market_id: "bonbeauty", evaluated: true, overdue_count: 1, alarm: null, delivery: { status: "delivered", delivered_via: "sentry", attempts: [], durable: { alert_id: "alrt_2" }, receipt: { verdict: "NEEDS-LIVE-RUN", alert_id: "alrt_2", delivered_via: "" } } as never },
        { population_type: "deferred_issuance_trace" as never, market_id: "bonbeauty", evaluated: true, overdue_count: 0, alarm: null, delivery: null },
        { population_type: "x" as never, market_id: "bonbeauty", evaluated: false, error: "e", delivery: { status: "failed", code: "ALERT_CHANNEL_ALL_FAILED", attempts: [] } },
      ],
    })
    expect(rows.map((r) => [r.delivery_status, r.delivered_via])).toEqual([
      ["delivered", "webhook"],
      ["delivered", ""],
      ["no_alarm", ""],
      ["failed", ""],
    ])
    expect(rows[0]).toMatchObject({ alert_id: "alrt_1", receipt_verdict: "PASS" })
    expect(rows[1]).toMatchObject({ alert_id: "alrt_2", receipt_verdict: "NEEDS-LIVE-RUN" })
  })
})

describe("Story 8.2 fix r2 — R-1 sonda bez ścieżki/query URL (NFR-10)", () => {
  it("token w ścieżce i query webhooka nie trafia do surowego wyjścia sondy", () => {
    const probe = probeZ5({
      env: {
        GP_ALERT_CHANNELS: "webhook",
        GP_ALERT_WEBHOOK_URL: "https://hooks.slack.com/services/T01/B02/SeCrEtToKeN?x=1",
        GP_ALERT_WEBHOOK_RECEIPT_URL: "https://webhook.site/0b7c9f1e-uuid-secret/log?token=QwErTy",
      },
      now: NOW,
    })
    const raw = probe.raw.join("\n")
    expect(raw).not.toMatch(/SeCrEtToKeN|services|uuid-secret|QwErTy|token=/)
    expect(raw).toContain("GP_ALERT_WEBHOOK_URL=https://hooks.slack.com")
    expect(redactUri("https://u:p@h.example:8443/a/b?c=d")).toBe("https://h.example:8443")
  })
})

describe("Story 8.2 fix r2 — R-5 niepoprawna struktura odpowiedzi = nazwany FAIL, nie wyjątek", () => {
  const delivered = { status: "delivered" as const, delivered_via: "webhook" as const, attempts: [{ channel: "webhook" as const, ok: true as const }] }
  const sentryDelivered = { status: "delivered" as const, delivered_via: "sentry" as const, attempts: [{ channel: "sentry" as const, ok: true as const }] }
  it.each([[{ entries: {} }], [{ entries: "error" }], ["plain"], [[null, 5]]])("webhook body %j ⇒ FAIL z kodem", async (body) => {
    const fetchStub = async () => ({ status: 200, json: async () => body })
    const v = await confirmAlertReceipt(ALERT_ID, delivered, { env: webhookEnv(), now: NOW, fetch: fetchStub })
    expect(v.verdict).toBe("FAIL")
    expect(v.delivered_via).toBe("")
    expect((v as { error_code: string }).error_code).toMatch(/^ALERT_RECEIPT_/)
  })
  it.each([[{ eventID: "e", tags: [null] }], [null], [{ eventID: "e", tags: "x" }]])("sentry body %j ⇒ FAIL z kodem", async (body) => {
    const env = { GP_ALERT_CHANNELS: "sentry", GP_ALERT_SENTRY_DSN: "https://k@o1.ingest.example/42", GP_ALERT_SENTRY_API_TOKEN: "t", GP_ALERT_SENTRY_ORG: "o", GP_ALERT_SENTRY_API_URL: "https://sentry.example" }
    const fetchStub = async () => ({ status: 200, json: async () => body })
    const v = await confirmAlertReceipt(ALERT_ID, sentryDelivered, { env, now: NOW, fetch: fetchStub })
    expect(v).toMatchObject({ verdict: "FAIL", delivered_via: "" })
    expect((v as { error_code: string }).error_code).toMatch(/^ALERT_RECEIPT_/)
  })
  it("fetch rzucający nie-Error ⇒ FAIL ALERT_RECEIVER_UNREACHABLE", async () => {
    const fetchStub = async () => {
      throw "boom"
    }
    const v = await confirmAlertReceipt(ALERT_ID, delivered, { env: webhookEnv(), now: NOW, fetch: fetchStub as never })
    expect(v).toMatchObject({ verdict: "FAIL", error_code: "ALERT_RECEIVER_UNREACHABLE" })
  })
})

describe("Story 8.2 fix r2 — R-3 Sentry API osobno od DSN, ponawianie odczytu", () => {
  it("odczyt idzie na GP_ALERT_SENTRY_API_URL, nie na host ingest z DSN; token nie jedzie na ingest", async () => {
    const urls: string[] = []
    const fetchStub = async (url: string) => {
      urls.push(url)
      return { status: 200, json: async () => ({ eventID: "ev1", tags: [{ key: "alert_id", value: ALERT_ID }] }) }
    }
    const env = { GP_ALERT_CHANNELS: "sentry", GP_ALERT_SENTRY_DSN: "https://k@o1.ingest.sentry.example/42", GP_ALERT_SENTRY_API_TOKEN: "t", GP_ALERT_SENTRY_ORG: "o", GP_ALERT_SENTRY_API_URL: "https://sentry.example" }
    const r = await readReceipt("sentry", ALERT_ID, { env, fetch: fetchStub })
    expect(r.ok).toBe(true)
    expect(urls[0]).toMatch(/^https:\/\/sentry\.example\/api\/0\/projects\/o\/42\/events\//)
    expect(urls.join()).not.toContain("ingest")
  })
  it("brak GP_ALERT_SENTRY_API_URL ⇒ czytnik nieskonfigurowany (NEEDS-LIVE-RUN), sonda nie READY", async () => {
    const env = { GP_ALERT_CHANNELS: "sentry", GP_ALERT_SENTRY_DSN: "https://k@o1.ingest.example/42", GP_ALERT_SENTRY_API_TOKEN: "t", GP_ALERT_SENTRY_ORG: "o" }
    expect(probeZ5({ env, now: NOW }).status).toBe("NEEDS-LIVE-RUN")
    const r = await readReceipt("sentry", ALERT_ID, { env, fetch: async () => ({ status: 200, json: async () => ({}) }) })
    expect(r).toMatchObject({ ok: false, unauthorized: true, code: "ALERT_RECEIPT_READER_NOT_CONFIGURED" })
  })
  it("zdarzenie opóźnione: 404, 404, potem odbiór ⇒ PASS po ponowieniu (ograniczonym)", async () => {
    let calls = 0
    const sleeps: number[] = []
    const fetchStub = async () => {
      calls += 1
      if (calls < 3) return { status: 404, json: async () => ({}) }
      return { status: 200, json: async () => ({ eventID: "ev1", tags: [{ key: "alert_id", value: ALERT_ID }] }) }
    }
    const env = { GP_ALERT_SENTRY_DSN: "https://k@o1.ingest.example/42", GP_ALERT_SENTRY_API_TOKEN: "t", GP_ALERT_SENTRY_ORG: "o", GP_ALERT_SENTRY_API_URL: "https://sentry.example", GP_ALERT_RECEIPT_READ_ATTEMPTS: "3", GP_ALERT_RECEIPT_READ_DELAY_MS: "250" }
    const r = await readReceipt("sentry", ALERT_ID, { env, fetch: fetchStub, sleep: async (ms) => void sleeps.push(ms) })
    expect(r.ok).toBe(true)
    expect(sleeps).toEqual([250, 250])
  })
  it("zdarzenie nie przychodzi w limicie ⇒ FAIL ALERT_RECEIPT_NOT_FOUND po N odczytach", async () => {
    let calls = 0
    const fetchStub = async () => {
      calls += 1
      return { status: 404, json: async () => ({}) }
    }
    const env = { GP_ALERT_SENTRY_DSN: "https://k@o1.ingest.example/42", GP_ALERT_SENTRY_API_TOKEN: "t", GP_ALERT_SENTRY_ORG: "o", GP_ALERT_SENTRY_API_URL: "https://sentry.example", GP_ALERT_RECEIPT_READ_ATTEMPTS: "4" }
    const r = await readReceipt("sentry", ALERT_ID, { env, fetch: fetchStub, sleep: async () => undefined })
    expect(r).toMatchObject({ ok: false, code: RECEIPT_NOT_FOUND })
    expect(calls).toBe(4)
  })
})
