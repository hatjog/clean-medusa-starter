/**
 * alert-receipt-live-evidence.ts — v1.17.0 Story 8.2 fix r2 (R-3, R-6; AD-72, DW-15-345).
 *
 * Czysty budowniczy evidence przebiegu żywego (`receipt-live.json`) z WYNIKÓW
 * realnych jobów alarmu (`recovery-population-alarm`, `compensation-failure-recovery-alarm`).
 * Werdykt odbioru pochodzi z `attemptAlertRow` (odczyt odbiorcy, `confirmAlertReceipt`);
 * budowniczy go tylko przepisuje — 2xx nadawcy bez werdyktu nigdy nie jest PASS.
 *
 * Wyjście:
 *  - `receipts[]` — kształt czytany przez `_grow/tools/validate_alert_channel_delivered_via.py`
 *    (`alert_id`, `verdict`, `delivered_via`, `receipt{alert_id, receiver_ref, read_at}`);
 *  - `alarm_delivery[]` — `delivered_via` per populacja (kształt `PopulationDeliveredVia`),
 *    wejście producenta SM-6 (`rls_hook_smoke_harness.py --alarm-delivery-json`).
 * Żaden URL/DSN/token nie trafia do wyjścia (NFR-10): sonda daje tylko schemat+host.
 */
import type { AlertDeliveryResult } from "./alert-channel"
import type { AlertReceiptVerdict } from "./alert-channel-receipt"

export type LiveDelivery = {
  source: string
  population_type: string
  market_id: string | null
  delivery: AlertDeliveryResult | null
}

export type LiveReceiptEntry = {
  source: string
  population_type: string
  market_id: string | null
  alert_id: string
  verdict: AlertReceiptVerdict["verdict"]
  delivered_via: string
  dedup_key?: string
  receipt?: { alert_id: string; receiver_ref: string; receiver_refs?: string[]; read_at: string }
  error_code?: string
  reason?: string
}

export type LiveAlarmDelivery = {
  population_type: string
  market_id: string | null
  alert_id: string
  delivery_status: string
  receipt_verdict: string
  delivered_via: string
}

export type ReceiptLiveEvidence = {
  schema: "gp.alert-receipt-live.v1"
  measured_at: string
  probe: { status: string; raw: string[] }
  receipts: LiveReceiptEntry[]
  alarm_delivery: LiveAlarmDelivery[]
}

type Carrier = { durable?: { alert_id?: string; dedup_key?: string } | false; receipt?: AlertReceiptVerdict; alert_id?: string }

export function buildReceiptLiveEvidence(input: {
  measured_at: string
  probe: { status: string; raw: string[] }
  deliveries: LiveDelivery[]
}): ReceiptLiveEvidence {
  const receipts: LiveReceiptEntry[] = []
  const alarm_delivery: LiveAlarmDelivery[] = []
  for (const d of input.deliveries) {
    const c = (d.delivery ?? {}) as Carrier
    const v = c.receipt
    const alertId = v?.alert_id ?? (c.durable && typeof c.durable === "object" ? c.durable.alert_id : undefined) ?? c.alert_id ?? ""
    const viaConfirmed = d.delivery?.status === "delivered" && v?.verdict === "PASS" ? v.delivered_via : ""
    alarm_delivery.push({
      population_type: d.population_type,
      market_id: d.market_id,
      alert_id: alertId,
      delivery_status: d.delivery ? d.delivery.status : "no_alarm",
      receipt_verdict: v?.verdict ?? "",
      delivered_via: viaConfirmed,
    })
    if (!d.delivery) continue
    const dedup_key = c.durable && typeof c.durable === "object" ? c.durable.dedup_key : undefined
    const base = { source: d.source, population_type: d.population_type, market_id: d.market_id, alert_id: alertId, ...(dedup_key ? { dedup_key } : {}) }
    if (v?.verdict === "PASS") {
      receipts.push({ ...base, verdict: "PASS", delivered_via: v.delivered_via, receipt: { alert_id: v.receipt.alert_id, receiver_ref: v.receipt.receiver_ref, ...(v.receipt.receiver_refs ? { receiver_refs: v.receipt.receiver_refs } : {}), read_at: v.receipt.read_at } })
    } else if (v?.verdict === "FAIL") {
      receipts.push({ ...base, verdict: "FAIL", delivered_via: "", error_code: v.error_code })
    } else if (v?.verdict === "NEEDS-LIVE-RUN") {
      receipts.push({ ...base, verdict: "NEEDS-LIVE-RUN", delivered_via: "", reason: v.reason })
    } else if (d.delivery.status === "deduplicated") {
      // Dostarczenie należy do wcześniej zapisanego wiersza — nie jest nowym odbiorem.
      continue
    } else if (input.probe.status !== "READY") {
      receipts.push({ ...base, verdict: "NEEDS-LIVE-RUN", delivered_via: "", reason: "Z5_MISSING" })
    } else {
      const code = d.delivery.status === "failed" ? d.delivery.code : "ALERT_RECEIPT_NOT_READ"
      receipts.push({ ...base, verdict: "FAIL", delivered_via: "", error_code: code })
    }
  }
  return { schema: "gp.alert-receipt-live.v1", measured_at: input.measured_at, probe: input.probe, receipts, alarm_delivery }
}
