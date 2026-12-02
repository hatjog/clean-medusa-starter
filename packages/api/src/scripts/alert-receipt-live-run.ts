#!/usr/bin/env node
/**
 * v1.17.0 Story 8.2 fix r2 (R-3) — śledzony punkt wejścia przebiegu żywego Z-5.
 *
 * Uruchamia REALNE joby alarmu (`compensation-failure-recovery-alarm`,
 * `recovery-population-alarm`) w procesie Medusy z kontenerem, z trwałym wierszem
 * `alert_delivery` i odczytem odbiorcy (`confirmAlertReceipt` w `attemptAlertRow`),
 * i zapisuje `receipt-live.json` (receipts + alarm_delivery per populacja).
 *
 * Polecenie (NEEDS-LIVE-RUN do Z-5; DSN/URL/token wyłącznie w env procesu, nigdy w repo):
 *   cd GP/backend && GP_INSTANCE_ID=gp-test GP_ALERT_CHANNELS=sentry,webhook \
 *     GP_ALERT_SENTRY_DSN=… GP_ALERT_SENTRY_API_URL=… GP_ALERT_SENTRY_API_TOKEN=… GP_ALERT_SENTRY_ORG=… \
 *     GP_ALERT_WEBHOOK_URL=… GP_ALERT_WEBHOOK_RECEIPT_URL=… \
 *     GP_ALERT_RECEIPT_LIVE_OUT=<repo>/_bmad-output/releases/v1.17.0/implementation-artifacts/evidence/8-2/receipt-live.json \
 *     pnpm exec medusa exec ./packages/api/src/scripts/alert-receipt-live-run.ts
 * Warunek wejścia: wiersz kompensacji / populacji po terminie na rynku z
 * `COMPENSATION_FAILURE_RECOVERY_ALARM_MARKETS` / `RECOVERY_POPULATION_ALARM_MARKETS`.
 */
import { writeFile } from "node:fs/promises"

import type { ExecArgs } from "@medusajs/framework/types"

import { probeZ5 } from "../lib/alert-channel-receipt"
import { buildReceiptLiveEvidence, type LiveDelivery } from "../lib/alert-receipt-live-evidence"
import { runCompensationFailureRecoveryAlarm } from "../jobs/compensation-failure-recovery-alarm"
import { runRecoveryPopulationAlarm } from "../jobs/recovery-population-alarm"

export const RECEIPT_LIVE_OUT_ENV_VAR = "GP_ALERT_RECEIPT_LIVE_OUT" as const

export default async function alertReceiptLiveRun({ container }: ExecArgs): Promise<void> {
  const out = process.env[RECEIPT_LIVE_OUT_ENV_VAR]?.trim()
  if (!out) throw new Error(`${RECEIPT_LIVE_OUT_ENV_VAR} jest wymagany (sciezka receipt-live.json)`)
  const probe = probeZ5()
  const deliveries: LiveDelivery[] = []
  const comp = await runCompensationFailureRecoveryAlarm(container)
  for (const a of comp.alarms) {
    deliveries.push({ source: "compensation-failure-recovery-alarm", population_type: a.alarm.population_type, market_id: a.alarm.market_id, delivery: a.delivery })
  }
  const pop = await runRecoveryPopulationAlarm(container)
  for (const o of pop.outcomes) {
    deliveries.push({ source: "recovery-population-alarm", population_type: o.population_type, market_id: o.market_id, delivery: o.delivery })
  }
  const doc = buildReceiptLiveEvidence({ measured_at: new Date().toISOString(), probe: { status: probe.status, raw: probe.raw }, deliveries })
  await writeFile(out, JSON.stringify(doc, null, 2) + "\n", "utf-8")
  console.log(`[alert-receipt-live-run] receipts=${doc.receipts.length} pass=${doc.receipts.filter((r) => r.verdict === "PASS").length} probe=${probe.status} out=${out}`)
}
