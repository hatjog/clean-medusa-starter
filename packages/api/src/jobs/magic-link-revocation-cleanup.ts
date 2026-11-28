import type { MedusaContainer } from "@medusajs/framework/types"
import { ContainerRegistrationKeys } from "@medusajs/framework/utils"
import type { Knex } from "knex"

import { PostgresMagicLinkStore } from "../lib/auth/magic-link-revocation"
import {
  isContainerRlsHookScoped,
  resolveSystemMarketRoster,
  runInSingleMarketContext,
} from "../lib/system-market-roster"

export const SCHEDULE_NAME = "magic-link-revocation-cleanup" as const
export const SCHEDULE_CRON = "15 3 * * *" as const

type JobLogger = {
  info: (message: string) => void
  warn: (message: string) => void
  error: (message: string, err?: unknown) => void
}

function resolveLogger(container: MedusaContainer | undefined): JobLogger {
  const fallback: JobLogger = {
    info: (message) => console.log(`[${SCHEDULE_NAME}] ${message}`),
    warn: (message) => console.warn(`[${SCHEDULE_NAME}] ${message}`),
    error: (message, err) => console.error(`[${SCHEDULE_NAME}] ${message}`, err),
  }

  try {
    const resolved = container?.resolve?.("logger") as Partial<JobLogger> | undefined
    if (resolved?.info) {
      return {
        info: resolved.info.bind(resolved),
        warn: (resolved.warn ?? resolved.info).bind(resolved),
        error: (resolved.error ?? resolved.info).bind(resolved),
      }
    }
  } catch {
    return fallback
  }

  return fallback
}

function resolveDb(container: MedusaContainer | undefined): Knex | null {
  try {
    return container?.resolve?.(ContainerRegistrationKeys.PG_CONNECTION) as Knex
  } catch {
    return null
  }
}

export default async function magicLinkRevocationCleanup(
  container: MedusaContainer
): Promise<void> {
  const logger = resolveLogger(container)
  const db = resolveDb(container)

  if (!db) {
    logger.warn("pg connection unavailable; skipping cleanup")
    return
  }

  const store = new PostgresMagicLinkStore(db)
  const cleanup = async () => ({
    revocations: await store.cleanupExpiredRevocations(),
    issued: await store.cleanupExpiredIssued(),
  })
  // Story 3.5 (AD-53, FR-2 T0): pod hookiem RLS acquire bez kontekstu rynku
  // jest odmową. Tabele unieważnień magic-linków są globalne (bez kolumny
  // rynku), więc przebieg jest JEDEN — w kontekście rynku-kotwicy rosteru
  // instancji (pierwszy rynek), nie N razy per rynek. Pusty roster = nazwana
  // odmowa `GP_SYSTEM_MARKET_ROSTER_EMPTY`, nie przebieg bez kontekstu.
  const origin = { surface: "job" as const, name: SCHEDULE_NAME }
  const { revocations: deletedRevocations, issued: deletedIssued } = isContainerRlsHookScoped(container)
    ? await runInSingleMarketContext(
        (await resolveSystemMarketRoster(container, origin, { error: (m, e) => logger.error(m, e) }))[0],
        origin,
        { error: (m, e) => logger.error(m, e) },
        cleanup
      )
    : await cleanup()
  logger.info(
    `deleted_revocations=${deletedRevocations} deleted_issued=${deletedIssued}`
  )
}

export const config = {
  name: SCHEDULE_NAME,
  schedule: SCHEDULE_CRON,
}
