/**
 * alert-delivery-retry.ts — v1.17.0 Story 8.1 AC2 (AD-72, KU-72.3, NFR-4).
 *
 * Job ponowień trwałych wierszy alarmu (`alert_delivery`): co minutę bierze
 * wiersze `pending` po terminie i ponawia wysyłkę `deliverAlert`. Wynik każdej
 * próby jest zapisany na wierszu; wyczerpanie = `exhausted` z kodem
 * `EXHAUSTED:<kod kanału>` i ERROR `ALERT_DELIVERY_EXHAUSTED`. Brak magazynu =
 * nazwany ERROR, nie cisza.
 */
import type { MedusaContainer } from "@medusajs/framework/types"

import { emitStructuredAlert } from "../lib/alert-emit"
import {
  ALERT_CODE_DURABLE_STORE_UNAVAILABLE,
  runAlertDeliveryRetry,
  type AlertRetryRunResult,
  type DurableDeps,
  type DurableStoreResolver,
} from "../lib/alert-delivery-durable"
import { acquireFreshPgConnection } from "../lib/payment/stripe-payment-intent-transport"

export const SCHEDULE_NAME = "alert-delivery-retry" as const
export const SCHEDULE_CRON = "* * * * *" as const

export async function runAlertDeliveryRetryJob(
  container: MedusaContainer,
  deps: DurableDeps & { resolveStore?: DurableStoreResolver } = {}
): Promise<AlertRetryRunResult | { failed: true; code: typeof ALERT_CODE_DURABLE_STORE_UNAVAILABLE }> {
  const emit = deps.emit ?? emitStructuredAlert
  const resolve =
    deps.resolveStore ?? (() => acquireFreshPgConnection(container as unknown as { resolve: (key: string) => unknown }))
  const handle = await resolve().catch(() => null)
  if (!handle) {
    emit({
      severity: "ERROR",
      code: ALERT_CODE_DURABLE_STORE_UNAVAILABLE,
      message: "Job ponowien alarmow bez magazynu alert_delivery — wiersze pending nieobsluzone",
      context: { job: SCHEDULE_NAME },
    })
    return { failed: true, code: ALERT_CODE_DURABLE_STORE_UNAVAILABLE }
  }
  try {
    return await runAlertDeliveryRetry(handle.client, { ...deps, emit })
  } finally {
    handle.release()
  }
}

export default async function alertDeliveryRetry(container: MedusaContainer) {
  return runAlertDeliveryRetryJob(container)
}

export const config = {
  name: SCHEDULE_NAME,
  schedule: SCHEDULE_CRON,
}
