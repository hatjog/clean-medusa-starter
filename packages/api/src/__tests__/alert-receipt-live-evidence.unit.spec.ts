/**
 * v1.17.0 Story 8.2 fix r2 (R-3, R-6) — budowniczy `receipt-live.json` z wyników
 * realnych jobów: kanał tylko z werdyktu odbiorcy, korelacja po `alert_id`,
 * brak Z-5 = NEEDS-LIVE-RUN (nigdy PASS), żadnego URL w wyjściu (NFR-10).
 */
import { describe, expect, it } from "@jest/globals"

import { buildReceiptLiveEvidence } from "../lib/alert-receipt-live-evidence"

const PASS = { verdict: "PASS", alert_id: "alrt_a", delivered_via: "webhook", receipt: { channel: "webhook", alert_id: "alrt_a", receiver_ref: "sink_1", read_at: "2026-12-02T10:00:00.000Z" } }

describe("Story 8.2 fix r2 — receipt-live.json z realnych jobów", () => {
  it("PASS tylko z werdyktem odbiorcy; 2xx bez werdyktu ≠ PASS; populacja bez alarmu = no_alarm", () => {
    const doc = buildReceiptLiveEvidence({
      measured_at: "2026-12-02T10:00:00.000Z",
      probe: { status: "READY", raw: ["GP_ALERT_WEBHOOK_URL=https://hooks.example"] },
      deliveries: [
        { source: "s", population_type: "compensation_failure", market_id: "m", delivery: { status: "delivered", delivered_via: "webhook", attempts: [], receipt: PASS } as never },
        { source: "s", population_type: "dlq_entry", market_id: "m", delivery: { status: "delivered", delivered_via: "sentry", attempts: [], durable: { alert_id: "alrt_b" } } as never },
        { source: "s", population_type: "deferred_issuance_trace", market_id: "m", delivery: null },
      ],
    })
    expect(doc.receipts.map((r) => [r.alert_id, r.verdict, r.delivered_via])).toEqual([
      ["alrt_a", "PASS", "webhook"],
      ["alrt_b", "FAIL", ""],
    ])
    expect(doc.receipts[0].receipt).toEqual({ alert_id: "alrt_a", receiver_ref: "sink_1", read_at: "2026-12-02T10:00:00.000Z" })
    expect(doc.alarm_delivery.map((a) => [a.population_type, a.delivery_status, a.delivered_via])).toEqual([
      ["compensation_failure", "delivered", "webhook"],
      ["dlq_entry", "delivered", ""],
      ["deferred_issuance_trace", "no_alarm", ""],
    ])
  })

  it("bez Z-5: dostarczenie bez werdyktu = NEEDS-LIVE-RUN, nigdy PASS", () => {
    const doc = buildReceiptLiveEvidence({
      measured_at: "x",
      probe: { status: "NEEDS-LIVE-RUN", raw: [] },
      deliveries: [{ source: "s", population_type: "dlq_entry", market_id: "m", delivery: { status: "failed", code: "ALERT_CHANNEL_NOT_CONFIGURED", attempts: [] } }],
    })
    expect(doc.receipts).toEqual([expect.objectContaining({ verdict: "NEEDS-LIVE-RUN", delivered_via: "" })])
  })

  it("r3: przenosi klucz trwałego wiersza i wszystkie odczytane wpisy ujścia", () => {
    const doc = buildReceiptLiveEvidence({
      measured_at: "2026-12-02T10:00:00.000Z", probe: { status: "READY", raw: [] },
      deliveries: [{ source: "s", population_type: "compensation_failure", market_id: "m", delivery: {
        status: "delivered", delivered_via: "webhook", attempts: [],
        durable: { alert_id: "alrt_a", dedup_key: "key_from_row" },
        receipt: { ...PASS, receipt: { ...PASS.receipt, receiver_refs: ["sink_1", "sink_2"] } },
      } as never }],
    })
    expect(doc.receipts[0]).toMatchObject({ dedup_key: "key_from_row", receipt: { receiver_refs: ["sink_1", "sink_2"] } })
  })
})
