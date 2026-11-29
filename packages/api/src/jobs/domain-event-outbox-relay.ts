/**
 * domain-event-outbox-relay — v1.17.0 Story 4.2 (AD-80, ADR-269 T3-A, KU-80.1/KU-80.4, NFR-4).
 *
 * Przekaźnik outboxu toru pieniądza: przebieg PER RYNEK z rosteru instancji pod
 * `runPerRosterMarket` (AD-53 — nośnik kontekstu; hook RLS ustawia rolę i GUC przy acquire),
 * uchwyt bazy wyłącznie `PG_CONNECTION` (S1-R6). Publikacja na szynę zdarzeń Medusy.
 *
 * Nierozwiązany `PG_CONNECTION`, szyna albo `GP_INSTANCE_ID` = nazwany błąd z kodem, nigdy
 * `catch → undefined` (NFR-4). Porażka rynku jest zbierana i job kończy się błędem.
 */
import type { MedusaContainer } from "@medusajs/framework/types"
import { ContainerRegistrationKeys, Modules } from "@medusajs/framework/utils"

import { alertKeyFromPayload, makeDurableDeliver } from "../lib/alert-delivery-durable"
import { hookedAlertStoreResolver } from "../lib/alert-delivery-store"
import { runPerRosterMarket } from "../lib/system-market-roster"
import type { SystemExecutionOrigin } from "../lib/system-market-context"
import {
  DomainEventOutboxError,
  relayOutboxForMarket,
  type OutboxAlarm,
  type OutboxKnexLike,
  type RelayResult,
} from "../modules/voucher/domain-event-outbox"

export const SCHEDULE_NAME = "domain-event-outbox-relay" as const
export const SCHEDULE_CRON = "* * * * *" as const
export const RELAY_ORIGIN: SystemExecutionOrigin = { surface: "job", name: SCHEDULE_NAME }

type EventBusLike = { emit: (event: { name: string; data: unknown }) => Promise<unknown> }
type Logger = { info: (m: string) => void; error: (m: string, e?: unknown) => void }

export type RelayJobDeps = {
  alarm?: OutboxAlarm
  env?: NodeJS.ProcessEnv
}

function resolveOrThrow<T>(container: MedusaContainer, key: string, code: "GP_OUTBOX_CONNECTION_UNRESOLVED" | "GP_OUTBOX_BUS_UNRESOLVED"): T {
  let value: unknown
  try {
    value = container.resolve(key)
  } catch (err) {
    throw new DomainEventOutboxError(code, `rozwiązanie ${key} nie powiodło się`, err)
  }
  if (!value) throw new DomainEventOutboxError(code, `rozwiązanie ${key} zwróciło pustą wartość`)
  return value as T
}

function consoleLogger(): Logger {
  return { info: (m) => console.log(`[${SCHEDULE_NAME}] ${m}`), error: (m, e) => console.error(`[${SCHEDULE_NAME}] ${m}`, e) }
}

function loggerOf(container: MedusaContainer): Logger {
  // Logger nie jest nośnikiem dowodu — brak loggera = jawny fallback na konsolę.
  try {
    const l = container.resolve("logger") as Partial<Logger> | undefined
    if (l?.info && l?.error) return { info: l.info.bind(l), error: l.error.bind(l) }
    return consoleLogger()
  } catch {
    return consoleLogger()
  }
}

export async function runDomainEventOutboxRelay(container: MedusaContainer, deps: RelayJobDeps = {}): Promise<RelayResult[]> {
  const env = deps.env ?? process.env
  const instanceId = env.GP_INSTANCE_ID?.trim()
  if (!instanceId) {
    throw new DomainEventOutboxError("GP_OUTBOX_INSTANCE_UNCONFIGURED", "brak GP_INSTANCE_ID — przekaźnik nie zgaduje instancji")
  }
  const db = resolveOrThrow<OutboxKnexLike>(container, ContainerRegistrationKeys.PG_CONNECTION, "GP_OUTBOX_CONNECTION_UNRESOLVED")
  const bus = resolveOrThrow<EventBusLike>(container, Modules.EVENT_BUS, "GP_OUTBOX_BUS_UNRESOLVED")
  if (typeof bus.emit !== "function") throw new DomainEventOutboxError("GP_OUTBOX_BUS_UNRESOLVED", "szyna bez emit()")
  const logger = loggerOf(container)
  const deliver = makeDurableDeliver(
    hookedAlertStoreResolver(container, { origin: RELAY_ORIGIN, env }),
    (payload) => alertKeyFromPayload(SCHEDULE_NAME, payload)
  )
  const alarm: OutboxAlarm =
    deps.alarm ??
    (async (alert) => {
      const r = (await deliver(alert)) as { status?: string }
      if (r?.status === "failed") throw new Error(`alarm_delivery_failed:${alert.code}`)
    })

  const failures: string[] = []
  const results = await runPerRosterMarket(
    container as unknown as { resolve: (key: string) => unknown },
    RELAY_ORIGIN,
    { error: (m, e) => logger.error(m, e) },
    async (marketId) => {
      try {
        return await relayOutboxForMarket(db, {
          instanceId,
          marketId,
          alarm,
          publish: async (envelope) => {
            await bus.emit({ name: envelope.event_type, data: envelope })
          },
        })
      } catch (err) {
        failures.push(`${marketId}:${(err as { error_code?: string }).error_code ?? (err as Error).name}`)
        logger.error(`market=${marketId} przebieg przekaźnika nieudany`, err)
        return null
      }
    }
  )
  // Kontrakt runPerRosterMarket (3.5): wynik per rynek jest NAZWANY — `failed`
  // (np. nieudane ustanowienie kontekstu rynku) liczy się jak porażka przebiegu.
  const done: RelayResult[] = []
  for (const r of results) {
    if (r.status === "failed") {
      failures.push(`${r.market_id}:${r.cause_code ?? r.error_code}`)
    } else if (r.value !== null) {
      done.push(r.value)
    }
  }
  logger.info(
    `delivered=${done.reduce((n, r) => n + r.delivered.length, 0)} retried=${done.reduce((n, r) => n + r.retried.length, 0)} ` +
      `dead_lettered=${done.reduce((n, r) => n + r.dead_lettered.length, 0)} failures=${failures.length}`
  )
  if (failures.length) {
    throw new DomainEventOutboxError("GP_OUTBOX_RELAY_FAILED", `nieudane rynki: ${failures.join(", ")}`)
  }
  return done
}

export default async function domainEventOutboxRelay(container: MedusaContainer): Promise<void> {
  await runDomainEventOutboxRelay(container)
}

export const config = {
  name: SCHEDULE_NAME,
  schedule: SCHEDULE_CRON,
}
