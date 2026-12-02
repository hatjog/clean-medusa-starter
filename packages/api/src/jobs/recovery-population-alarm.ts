/**
 * recovery-population-alarm — v1.16.0 Story 11.3 AC-2 (FR-11, FR-12, FR-14, AD-48, NFR-4; D-33).
 *
 * Runtime alarm dwóch populacji dostępnych przez wejście odczytu 4.7, które
 * scheduler 4.3 jeszcze nie obejmował: `deferred_issuance_trace` i `dlq_entry`
 * (populacja `compensation_failure` zostaje na `compensation-failure-recovery-alarm`).
 * Każda populacja ma OSOBNY adapter (loader, deadline, eskalacja, deduplikacja —
 * `lib/recovery/recovery-population-adapters.ts`).
 *
 *  - Walidacja rejestru PRZY STARCIE: ładowanie modułu przez scheduler rzuca
 *    `RecoveryPopulationAdapterMissingError`, gdy brak adaptera (DW-15-342 p.1).
 *  - Agregacja per przebieg: JEDEN alarm zbiorczy na populację i rynek z listą
 *    identyfikatorów (DW-15-342 p.3, DW-15-333 p.3 — zamiast WARN co wiersz).
 *  - Porażka odczytu populacji ⇒ RUN_FAILED tym samym kanałem trwałym
 *    (`deliverAlert`), z `context.error` po sanitizacji; pozostałe populacje
 *    i rynki są oceniane dalej.
 *  - Kanał nie zależy od Brevo; niedostępność dowolnego dostawcy e-mail nie
 *    ukrywa alarmu. Wynik pre-push nie zastępuje tego monitorowania.
 */
import type { MedusaContainer } from "@medusajs/framework/types"

import {
  sanitizeAttemptError,
  type AlertDeliveryResult,
  type DeliverAlertDeps,
} from "../lib/alert-channel"
import { emitStructuredAlert, type StructuredAlertPayload } from "../lib/alert-emit"
import { alertKeyFromPayload, makeDurableDeliver } from "../lib/alert-delivery-durable"
import { hookedAlertStoreResolver } from "../lib/alert-delivery-store"
import { marketContextStorage } from "../lib/market-context"
import { queryUnderMarketContext } from "../lib/payment/stripe-payment-intent-transport"
import type { TraceQueryClient } from "../lib/recovery/deferred-issuance-trace"
import type { RecoveryPopulationType } from "../lib/recovery/recovery-action-contract"
import {
  aggregateRecoveryAlarm,
  DEFAULT_RECOVERY_ALARM_ADAPTERS,
  RECOVERY_POPULATION_ALARM_JOB_POPULATIONS,
  validateRecoveryAlarmRegistryAtStartup,
  type AggregatedRecoveryAlarm,
  type RecoveryPopulationAdapterRegistry,
} from "../lib/recovery/recovery-population-adapters"
import {
  runInSystemMarketContext,
  SystemMarketContextError,
  type SystemExecutionOrigin,
  type SystemMarketScope,
} from "../lib/system-market-context"

export const SCHEDULE_NAME = "recovery-population-alarm" as const
export const SCHEDULE_CRON = "*/15 * * * *" as const
export const MARKETS_ENV_VAR = "RECOVERY_POPULATION_ALARM_MARKETS" as const
export const ALERT_CODE_RUN_FAILED = "RECOVERY_POPULATION_ALARM_RUN_FAILED" as const
export const ALARM_ORIGIN: SystemExecutionOrigin = { surface: "job", name: SCHEDULE_NAME }

// Start: brak adaptera zatrzymuje rejestrację joba (fail-loud przy ładowaniu modułu).
validateRecoveryAlarmRegistryAtStartup(DEFAULT_RECOVERY_ALARM_ADAPTERS)

export type PopulationAlarmOutcome =
  | { population_type: RecoveryPopulationType; market_id: string; evaluated: true; overdue_count: number; alarm: AggregatedRecoveryAlarm | null; delivery: AlertDeliveryResult | null }
  | { population_type: RecoveryPopulationType; market_id: string; evaluated: false; error: string; delivery: AlertDeliveryResult }

export type RecoveryPopulationAlarmRunResult = {
  evaluated: boolean
  markets: string[]
  outcomes: PopulationAlarmOutcome[]
  failure?: { reason: string; error: string; delivery: AlertDeliveryResult }
}

/**
 * Story 8.2 (AD-72, DW-15-345): `delivered_via` per populacja z wyniku przebiegu —
 * wejście evidence SM-6 (`sm-6-recovery.yaml`, sekcja `alarm_delivery`). Populacja
 * bez dostarczenia ma pusty kanał (`""`), nigdy domyślny; status dostarczenia nazwany.
 *
 * Fix r2 (R-2/R-6): kanał pochodzi WYŁĄCZNIE z werdyktu odczytu odbiorcy
 * (`receipt.verdict === "PASS"`), nie z 2xx nadawcy; `alert_id` koreluje wpis
 * z `receipt-live.json`. Przebieg joba emituje ten zestaw jako zdarzenie
 * `RECOVERY_ALARM_DELIVERED_VIA` (realna ścieżka; producent SM-6 przepisuje je
 * do `alarm_delivery` — `_grow/tools/rls_hook_smoke_harness.py --alarm-delivery-json`).
 */
export const ALERT_CODE_DELIVERED_VIA = "RECOVERY_ALARM_DELIVERED_VIA" as const

export type PopulationDeliveredVia = {
  population_type: RecoveryPopulationType
  market_id: string
  alert_id: string
  delivery_status: AlertDeliveryResult["status"] | "no_alarm"
  receipt_verdict: "PASS" | "FAIL" | "NEEDS-LIVE-RUN" | ""
  delivered_via: string
}

type ReceiptCarrier = {
  durable?: { alert_id?: string } | false
  receipt?: { verdict: "PASS" | "FAIL" | "NEEDS-LIVE-RUN"; alert_id?: string; delivered_via?: string }
}

export function deliveredViaByPopulation(result: RecoveryPopulationAlarmRunResult): PopulationDeliveredVia[] {
  return result.outcomes.map((o) => {
    const carrier = (o.delivery ?? {}) as ReceiptCarrier
    const receipt = carrier.receipt
    const durableId = carrier.durable && typeof carrier.durable === "object" ? carrier.durable.alert_id : undefined
    return {
      population_type: o.population_type,
      market_id: o.market_id,
      alert_id: receipt?.alert_id ?? durableId ?? "",
      delivery_status: o.delivery ? o.delivery.status : "no_alarm",
      receipt_verdict: receipt?.verdict ?? "",
      delivered_via:
        o.delivery && o.delivery.status === "delivered" && receipt?.verdict === "PASS" ? (receipt.delivered_via ?? "") : "",
    }
  })
}

export type RecoveryPopulationAlarmDeps = {
  env?: NodeJS.ProcessEnv
  registry?: RecoveryPopulationAdapterRegistry
  emit?: (payload: StructuredAlertPayload) => void
  deliver?: (alert: StructuredAlertPayload, deps?: DeliverAlertDeps) => Promise<AlertDeliveryResult>
  deliverDeps?: DeliverAlertDeps
  clientForMarket?: (container: MedusaContainer, context: { market_id: string; instance_id: string }) => TraceQueryClient
}

export function readDeclaredMarkets(env: NodeJS.ProcessEnv = process.env): string[] | undefined {
  const raw = env[MARKETS_ENV_VAR]
  if (raw === undefined) return undefined
  return raw
    .split(",")
    .map((m) => m.trim())
    .filter((m) => m.length > 0)
}

function defaultClientForMarket(container: MedusaContainer, context: { market_id: string; instance_id: string }): TraceQueryClient {
  return {
    query: async <T = Record<string, unknown>>(sql: string, values?: ReadonlyArray<unknown>) => {
      const result = await queryUnderMarketContext<T>(container as unknown as { resolve: (key: string) => unknown }, context, sql, values ?? [])
      return { rows: result.rows, rowCount: result.rows.length }
    },
  }
}

function errorText(err: unknown): string {
  return sanitizeAttemptError(err instanceof Error ? err.message : String(err))
}

export async function runRecoveryPopulationAlarm(
  container: MedusaContainer,
  deps: RecoveryPopulationAlarmDeps = {}
): Promise<RecoveryPopulationAlarmRunResult> {
  const registry = deps.registry ?? DEFAULT_RECOVERY_ALARM_ADAPTERS
  validateRecoveryAlarmRegistryAtStartup(registry, RECOVERY_POPULATION_ALARM_JOB_POPULATIONS)
  const emitAlert = deps.emit ?? emitStructuredAlert
  // Story 8.1 (AD-72): domyślnie alarm jest zapisany trwale (`alert_delivery`) PRZED wysłaniem.
  const deliver =
    deps.deliver ??
    makeDurableDeliver(
      // fix r1: połączenie pod hookiem RLS — w kontekście rynku albo rynku-kotwicy (alarm przebiegu).
      hookedAlertStoreResolver(container, { origin: ALARM_ORIGIN, env: deps.env, fallbackMarkets: readDeclaredMarkets(deps.env ?? process.env) }),
      (payload) => alertKeyFromPayload(SCHEDULE_NAME, payload)
    )
  const env = deps.env ?? process.env
  const deliverDeps = deps.deliverDeps ?? { env, emit: emitAlert }
  const clientForMarket = deps.clientForMarket ?? defaultClientForMarket
  const declared = readDeclaredMarkets(env)
  const result: RecoveryPopulationAlarmRunResult = { evaluated: false, markets: declared ?? [], outcomes: [] }

  const send = async (payload: StructuredAlertPayload): Promise<AlertDeliveryResult> => {
    emitAlert(payload)
    return deliver(payload, deliverDeps)
  }

  const scope = {
    markets: declared as unknown as readonly string[],
    origin: ALARM_ORIGIN,
    logger: {
      warn: (message: string, meta?: Record<string, unknown>) => console.warn(`[${SCHEDULE_NAME}] ${message} ${JSON.stringify(meta ?? {})}`),
      error: (message: string, meta?: Record<string, unknown>) => console.error(`[${SCHEDULE_NAME}] ${message} ${JSON.stringify(meta ?? {})}`),
    },
  } satisfies SystemMarketScope

  try {
    await runInSystemMarketContext(scope, async (marketId) => {
      const instanceId = marketContextStorage.getStore()?.instance_id ?? ""
      for (const population of RECOVERY_POPULATION_ALARM_JOB_POPULATIONS) {
        const adapter = registry.get(population)!
        try {
          if (!instanceId) throw new Error(`brak instance_id w kontekscie rynku ${marketId}`)
          const rows = await adapter.loader(clientForMarket(container, { market_id: marketId, instance_id: instanceId }))
          const alarm = aggregateRecoveryAlarm(adapter, rows, { market_id: marketId, instance_id: instanceId })
          const delivery = alarm
            ? await send({
                severity: alarm.severity,
                code: alarm.alarm_code,
                message: `Populacja ${population}: ${alarm.overdue_count} wierszy po terminie na rynku ${marketId} (najwczesniejszy ${alarm.earliest_deadline})`,
                context: { ...alarm },
              })
            : null
          result.outcomes.push({ population_type: population, market_id: marketId, evaluated: true, overdue_count: alarm?.overdue_count ?? 0, alarm, delivery })
        } catch (err) {
          const error = errorText(err)
          const delivery = await send({
            severity: "ERROR",
            code: ALERT_CODE_RUN_FAILED,
            message: `Alarm populacji ${population}: rynek ${marketId} nieoceniony (read_failed)`,
            context: { reason: "read_failed", population_type: population, market_id: marketId, error },
          })
          result.outcomes.push({ population_type: population, market_id: marketId, evaluated: false, error, delivery })
        }
      }
    })
  } catch (err) {
    const reason = err instanceof SystemMarketContextError ? `market_context_denied:${err.reason}` : "run_failed"
    const error = errorText(err)
    const delivery = await send({
      severity: "ERROR",
      code: ALERT_CODE_RUN_FAILED,
      message: `Alarm populacji recovery nie wykonal sie (${reason})`,
      context: { reason, error, markets_env_var: MARKETS_ENV_VAR },
    })
    result.failure = { reason, error, delivery }
    return result
  }
  result.evaluated = result.outcomes.length > 0 && result.outcomes.every((o) => o.evaluated)
  // fix r2 (R-6): `delivered_via` per populacja wychodzi z realnego przebiegu joba.
  emitAlert({
    severity: "INFO",
    code: ALERT_CODE_DELIVERED_VIA,
    message: `Alarm populacji recovery: delivered_via per populacja (${result.outcomes.length})`,
    context: { populations: deliveredViaByPopulation(result) },
  })
  return result
}

export default async function recoveryPopulationAlarm(container: MedusaContainer): Promise<RecoveryPopulationAlarmRunResult> {
  return runRecoveryPopulationAlarm(container)
}

export const config = {
  name: SCHEDULE_NAME,
  schedule: SCHEDULE_CRON,
}
