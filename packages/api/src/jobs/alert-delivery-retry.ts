/**
 * alert-delivery-retry.ts — v1.17.0 Story 8.1 AC2 (AD-72, KU-72.3, NFR-4).
 *
 * Job ponowień trwałych wierszy alarmu (`alert_delivery`): co minutę bierze
 * wiersze `pending` po terminie i ponawia wysyłkę `deliverAlert`. Wynik każdej
 * próby jest zapisany na wierszu; wyczerpanie = `exhausted` z kodem
 * `EXHAUSTED:<kod kanału>` i ERROR `ALERT_DELIVERY_EXHAUSTED`. Brak magazynu =
 * nazwany ERROR, nie cisza.
 *
 * Fix r1: połączenie jest brane pod hookiem RLS w JAWNYM kontekście systemowym
 * rynku-kotwicy (`GP_ALERT_DELIVERY_MARKETS`, a bez niej
 * `COMPENSATION_FAILURE_RECOVERY_ALARM_MARKETS`) — wcześniej job wołał
 * `acquireFreshPgConnection` bez rynku, hook odrzucał acquire i wiersze `pending`
 * zostawały bez ponowień. Brak deklaracji = nazwany ERROR z powodem odmowy.
 */
import type { MedusaContainer } from "@medusajs/framework/types"

import { emitStructuredAlert } from "../lib/alert-emit"
import { deliverAlert } from "../lib/alert-channel"
import {
  ALERT_CODE_DURABLE_STORE_UNAVAILABLE,
  DIRECT_SEND_REASON,
  runAlertDeliveryRetry,
  type AlertRetryRunResult,
  type DurableDeps,
  type DurableStoreResolver,
} from "../lib/alert-delivery-durable"
import { alertStoreAnchorMarkets, hookedAlertStoreResolver, parseMarkets } from "../lib/alert-delivery-store"
import { SystemMarketContextError } from "../lib/system-market-context"
import { runInSingleMarketContext } from "../lib/system-market-roster"

export const SCHEDULE_NAME = "alert-delivery-retry" as const
export const SCHEDULE_CRON = "* * * * *" as const
export const FALLBACK_MARKETS_ENV_VAR = "COMPENSATION_FAILURE_RECOVERY_ALARM_MARKETS" as const

export async function runAlertDeliveryRetryJob(
  container: MedusaContainer,
  deps: DurableDeps & { resolveStore?: DurableStoreResolver } = {}
): Promise<
  | AlertRetryRunResult
  | { failed: true; code: typeof ALERT_CODE_DURABLE_STORE_UNAVAILABLE; reason?: string; direct_send?: string }
> {
  const emit = deps.emit ?? emitStructuredAlert
  const env = deps.env ?? process.env
  const resolve =
    deps.resolveStore ??
    hookedAlertStoreResolver(container, {
      origin: { surface: "job", name: SCHEDULE_NAME },
      env,
      fallbackMarkets: parseMarkets(env[FALLBACK_MARKETS_ENV_VAR]),
    })
  let reason = "store_unresolved"
  // Story 3.5 (T3, AD-53): nośnik wołany WPROST w jobie — połączenie bierze
  // się w kontekście rynku-kotwicy; brak deklaracji = nazwana odmowa nośnika
  // (`SystemMarketContextError`), zamieniana niżej na STORE_UNAVAILABLE.
  // Wstrzyknięty `resolveStore` (testy) zachowuje własny kontekst.
  const fallback = parseMarkets(env[FALLBACK_MARKETS_ENV_VAR])
  const anchor = alertStoreAnchorMarkets(env, fallback)?.[0] ?? null
  // Bez deklaracji rynków resolver sam daje nazwaną odmowę
  // `markets_not_declared` (nie „pusta lista”), więc nośnik nie jest wołany.
  const acquire = deps.resolveStore || anchor === null
    ? resolve
    : () => runInSingleMarketContext(anchor, { surface: "job", name: SCHEDULE_NAME }, { error: () => undefined }, resolve)
  const handle = await acquire().catch((err: unknown) => {
    reason = err instanceof SystemMarketContextError ? `market_context_denied:${err.reason}` : "store_acquire_failed"
    return null
  })
  if (!handle) {
    emit({
      severity: "ERROR",
      code: ALERT_CODE_DURABLE_STORE_UNAVAILABLE,
      message: `Job ponowien alarmow bez magazynu alert_delivery (${reason}) — wiersze pending nieobsluzone`,
      context: { job: SCHEDULE_NAME, reason },
    })
    // Fix r3 (codex F2): awaria magazynu w jobie ponowień jest alarmem o awarii
    // magazynu — idzie kanałem BEZ trwałego wiersza (`durable: false`), nie tylko do emitera.
    const alert = {
      severity: "ERROR" as const,
      code: ALERT_CODE_DURABLE_STORE_UNAVAILABLE,
      message: `Job ponowien alarmow bez magazynu alert_delivery (${reason}) — wiersze pending nieobsluzone`,
      context: { job: SCHEDULE_NAME, reason, durable: false, direct_send_reason: DIRECT_SEND_REASON },
    }
    const deliver = deps.deliver ?? deliverAlert
    const direct = await deliver(alert, deps.deliverDeps ?? { env, emit }).catch(() => null)
    return { failed: true, code: ALERT_CODE_DURABLE_STORE_UNAVAILABLE, reason, direct_send: direct?.status ?? "failed" }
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
