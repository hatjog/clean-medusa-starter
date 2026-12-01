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
      env: { GP_ALERT_CHANNELS: "sentry", GP_ALERT_SENTRY_DSN: "https://secretkey@o1.ingest.example/42", GP_ALERT_SENTRY_API_TOKEN: "tok_secret", GP_ALERT_SENTRY_ORG: "gp-org" },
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
        { population_type: "compensation_failure" as never, market_id: "bonbeauty", evaluated: true, overdue_count: 1, alarm: null, delivery: { status: "delivered", delivered_via: "webhook", attempts: [] } },
        { population_type: "deferred_issuance_trace" as never, market_id: "bonbeauty", evaluated: true, overdue_count: 0, alarm: null, delivery: null },
        { population_type: "x" as never, market_id: "bonbeauty", evaluated: false, error: "e", delivery: { status: "failed", code: "ALERT_CHANNEL_ALL_FAILED", attempts: [] } },
      ],
    })
    expect(rows.map((r) => [r.delivery_status, r.delivered_via])).toEqual([
      ["delivered", "webhook"],
      ["no_alarm", ""],
      ["failed", ""],
    ])
  })
})
