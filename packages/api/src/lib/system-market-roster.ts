/**
 * v1.16.0 Story 8.7 (DW-15-374) — wykonanie asynchroniczne (job/subscriber)
 * PER RYNEK z rosteru instancji, pod tym samym nośnikiem co `/store/*`
 * (`runInSystemMarketContext` → ALS → hook RLS ustawia rolę i GUC przy acquire).
 *
 * Roster: wstrzyknięty `gp_market_loader` albo projekcja gp-config instancji
 * (`resolveRetentionMarkets`). Pusty roster to NAZWANA odmowa, nie cichy no-op.
 */
import { promises as fs } from "node:fs"
import path from "node:path"
import yaml from "js-yaml"

import { resolveRetentionMarkets } from "../modules/voucher-pii/recipient-retention-markets"
import { emitStructuredAlert } from "./alert-emit"
import { resolveProjectionConfigRoot } from "./market-config-projection-reader"
import { marketContextStorage, resolveRuntimeInstanceId } from "./market-context"
import { isRlsPoolHookInstalled } from "./rls-pool-hook"
import { runInSystemMarketContext, assertSystemMarketContextHookArmed, type SystemExecutionOrigin } from "./system-market-context"

export class SystemMarketRosterError extends Error {
  readonly error_code = "GP_SYSTEM_MARKET_ROSTER_EMPTY"
  constructor(readonly origin: SystemExecutionOrigin, readonly reason: string) {
    super(`${origin.surface}:${origin.name}: brak rynków w rosterze instancji (${reason}) — przebieg odmówiony`)
    this.name = "SystemMarketRosterError"
  }
}

/**
 * v1.17.0 Story 3.5 (KU-53.10, AD-53): rejestr rynków instancji
 * (`<GP_CONFIG_ROOT>/<instancja>/instance.yaml` → `markets[].market_id`) wymienia
 * rynek, którego katalogu (`markets/<rynek>/market.yaml`) nie ma w runtime.
 * To NAZWANA odmowa startu joba — nie ciche pominięcie rynku z rosteru.
 */
export class SystemMarketRosterRegistryMismatchError extends Error {
  readonly error_code = "GP_SYSTEM_MARKET_ROSTER_REGISTRY_MISMATCH"
  constructor(readonly origin: SystemExecutionOrigin, readonly missing: readonly string[], readonly registry: string) {
    super(
      `${origin.surface}:${origin.name}: rynki z rejestru instancji bez katalogu w runtime ` +
        `(${missing.join(",")}; rejestr ${registry}) — start odmówiony`
    )
    this.name = "SystemMarketRosterRegistryMismatchError"
  }
}

/** v1.17.0 Story 3.5 (KU-53.10): kod alarmu porażki jednego rynku w przebiegu per rynek. */
export const SYSTEM_ROSTER_MARKET_FAILED_CODE = "GP_SYSTEM_ROSTER_MARKET_FAILED" as const

/**
 * Wynik per rynek przebiegu `runPerRosterMarket`. Porażka jednego rynku jest
 * NAZWANYM wynikiem (z alarmem), nie przerwaniem przebiegu pozostałych rynków.
 */
export type PerRosterMarketOutcome<T> =
  | { market_id: string; status: "ok"; value: T }
  | {
      market_id: string
      status: "failed"
      error_code: typeof SYSTEM_ROSTER_MARKET_FAILED_CODE
      error_class: string
      cause_code: string | null
      /** Oryginalny błąd — dla wołającego, który musi go obsłużyć (np. ścieżka DLQ). */
      error: unknown
    }

type ContainerLike = { resolve: (key: string) => unknown }
type RosterLogger = { error: (msg: string, meta?: unknown) => void }

function resolveLoader(container: ContainerLike): { listActive: () => Promise<string[]> } | null {
  try {
    return (container.resolve("gp_market_loader") as { listActive: () => Promise<string[]> }) ?? null
  } catch {
    return null
  }
}

export async function resolveSystemMarketRoster(
  container: ContainerLike,
  origin: SystemExecutionOrigin,
  logger: RosterLogger
): Promise<string[]> {
  const resolution = await resolveRetentionMarkets({
    logger: { error: (m, e) => logger.error(m, e) },
    injectedLoader: resolveLoader(container),
    // Zawężenie env retencji PII nie dotyczy innych powierzchni.
    env: { ...process.env, VOUCHER_PII_RETENTION_MARKETS: "" },
  })
  if (resolution.markets.length === 0) {
    throw new SystemMarketRosterError(origin, resolution.no_markets?.reason ?? "empty")
  }
  if (resolution.source === "gp_config_projection") {
    await assertRegistryMarketsPresent(origin, resolution.markets, logger)
  }
  return resolution.markets
}

/**
 * KU-53.10 (druga połowa): rynek z rejestru instancji bez katalogu w runtime.
 * Brak pliku rejestru = brak źródła porównania (projekcja runtime pozostaje
 * rosterem); nieczytelny albo niepoprawny rejestr = odmowa, nie pominięcie.
 */
async function assertRegistryMarketsPresent(
  origin: SystemExecutionOrigin,
  runtimeMarkets: readonly string[],
  logger: RosterLogger,
  env: NodeJS.ProcessEnv = process.env
): Promise<void> {
  const instanceId = resolveRuntimeInstanceId(env.GP_INSTANCE_ID)
  if (!instanceId) return
  const registry = path.join(resolveProjectionConfigRoot(env), instanceId, "instance.yaml")
  let raw: string
  try {
    raw = await fs.readFile(registry, "utf8")
  } catch (err) {
    if ((err as NodeJS.ErrnoException)?.code === "ENOENT") return
    throw new SystemMarketRosterRegistryMismatchError(origin, ["<registry_unreadable>"], registry)
  }
  let doc: unknown
  try {
    doc = yaml.load(raw)
  } catch {
    throw new SystemMarketRosterRegistryMismatchError(origin, ["<registry_unparseable>"], registry)
  }
  const entries = (doc as { markets?: unknown } | null)?.markets
  if (!Array.isArray(entries)) return
  const present = new Set(runtimeMarkets)
  const missing = entries
    .map((e) => (e as { market_id?: unknown } | null)?.market_id)
    .filter((m): m is string => typeof m === "string" && m.length > 0 && !present.has(m))
    .sort()
  if (missing.length > 0) {
    const error = new SystemMarketRosterRegistryMismatchError(origin, missing, registry)
    logger.error(error.message, { error_code: error.error_code, missing, origin: origin.name })
    emitStructuredAlert({
      severity: "ERROR",
      code: error.error_code,
      message: error.message,
      context: { surface: origin.surface, name: origin.name, missing },
    })
    throw error
  }
}

export async function runPerRosterMarket<T>(
  container: ContainerLike,
  origin: SystemExecutionOrigin,
  logger: RosterLogger & { warn?: (m: string, meta?: Record<string, unknown>) => void },
  work: (marketId: string, roster: readonly string[]) => Promise<T>
): Promise<PerRosterMarketOutcome<T>[]> {
  assertSystemMarketContextHookArmed(origin, logger, container)
  const markets = await resolveSystemMarketRoster(container, origin, logger)
  // Story 3.5 (KU-53.10): porażka rynku jest izolowana — przebieg pozostałych
  // rynków trwa, a porażka jest nazwanym wynikiem per rynek z alarmem ERROR.
  // Odmowy nośnika (pusta lista, zły identyfikator) nadal przerywają start.
  return runInSystemMarketContext(
    { markets, instanceId: process.env.GP_INSTANCE_ID, origin, logger: { error: (m, meta) => logger.error(m, meta) } },
    async (marketId): Promise<PerRosterMarketOutcome<T>> => {
      try {
        return { market_id: marketId, status: "ok", value: await work(marketId, markets) }
      } catch (err) {
        const error_class = (err as Error)?.name ?? typeof err
        const cause_code =
          typeof (err as { error_code?: unknown })?.error_code === "string"
            ? ((err as { error_code: string }).error_code)
            : typeof (err as { code?: unknown })?.code === "string"
              ? ((err as { code: string }).code)
              : null
        const message = `${origin.surface}:${origin.name}: porażka rynku ${marketId} — pozostałe rynki kontynuują`
        logger.error(message, { error_code: SYSTEM_ROSTER_MARKET_FAILED_CODE, market_id: marketId, error_class, cause_code })
        emitStructuredAlert({
          severity: "ERROR",
          code: SYSTEM_ROSTER_MARKET_FAILED_CODE,
          message,
          context: { surface: origin.surface, name: origin.name, market_id: marketId, error_class, cause_code },
        })
        return {
          market_id: marketId,
          status: "failed",
          error_code: SYSTEM_ROSTER_MARKET_FAILED_CODE,
          error_class,
          cause_code,
          error: err,
        }
      }
    }
  )
}

/**
 * Story 8.7 fix (R-3/R-7, AD-21): wiersz bez rynku albo z rynkiem spoza rosteru
 * nie trafia do żadnego przebiegu per rynek. To NAZWANY sygnał, nie ciche
 * pominięcie — kod błędu w logu, liczony raz na wywołanie (pierwszy rynek rosteru).
 */
export const SYSTEM_ROSTER_ROW_OUTSIDE_ROSTER_CODE = "GP_SYSTEM_ROW_OUTSIDE_ROSTER" as const

export function isOutsideRoster(marketId: string | null | undefined, roster: readonly string[]): boolean {
  return !marketId || !roster.includes(marketId)
}

/**
 * Story 8.7 fix (R-3): jedno wykonanie w kontekście DOKŁADNIE jednego rynku
 * (np. zapis DLQ po wyjściu z przebiegu per rynek). Rynek pusty jest odmową
 * (`SystemMarketContextError`), nie wykonaniem bez kontekstu.
 */
export async function runInSingleMarketContext<T>(
  marketId: string | null | undefined,
  origin: SystemExecutionOrigin,
  logger: RosterLogger,
  work: () => Promise<T>
): Promise<T> {
  const [result] = await runInSystemMarketContext(
    {
      markets: marketId ? [marketId] : [],
      instanceId: process.env.GP_INSTANCE_ID,
      origin,
      logger: { error: (m, meta) => logger.error(m, meta) },
    },
    () => work()
  )
  return result
}

/**
 * v1.17.0 Story 3.5 (AD-53): czy `PG_CONNECTION` kontenera ma zainstalowany
 * hook RLS. Pod hookiem acquire bez kontekstu rynku jest odmową, więc
 * powierzchnia asynchroniczna MUSI wejść w nośnik; bez hooka (testy
 * jednostkowe z atrapą kontenera) wykonanie zostaje bezpośrednie.
 */
export function isContainerRlsHookScoped(container: ContainerLike | undefined | null): boolean {
  try {
    const db = container?.resolve?.("__pg_connection__")
    return isRlsPoolHookInstalled(db as never)
  } catch {
    return false
  }
}

/**
 * v1.17.0 Story 3.5 fix (F-HIGH voucher.claimed): rynek zdarzenia dla
 * subscribera pod hookiem RLS. Pierwszeństwo ma rynek z danych zdarzenia;
 * `medusa-config.ts` używa @medusajs/event-bus-redis: worker BullMQ NIE
 * dziedziczy ALS żądania `/store/*`, więc emitent musi wysłać market_id.
 * ALS jest tylko fallbackiem przy wywołaniu w tym samym procesie (np. bus
 * lokalny), a nie mechanizmem przenoszenia rynku przez Redis.
 * Brak obu = `null` → `runInSingleMarketContext` odmawia nazwaniem
 * (`markets_empty`), nigdy nie wykonuje bez kontekstu. Rozjazd rynku zdarzenia
 * z odziedziczonym jest odmową — zdarzenie nie przeskakuje między rynkami.
 */
export function resolveEventMarketId(eventMarketId: unknown): string | null {
  const explicit = typeof eventMarketId === "string" && eventMarketId.trim() ? eventMarketId.trim() : null
  const inherited = marketContextStorage.getStore()?.market_id ?? null
  if (explicit && inherited && explicit !== inherited) {
    throw new SystemMarketEventMarketMismatchError(explicit, inherited)
  }
  return explicit ?? inherited
}

export class SystemMarketEventMarketMismatchError extends Error {
  readonly error_code = "GP_SYSTEM_EVENT_MARKET_MISMATCH"
  constructor(readonly eventMarketId: string, readonly inheritedMarketId: string) {
    super(`rynek zdarzenia '${eventMarketId}' różny od rynku nośnika '${inheritedMarketId}' — odmowa`)
    this.name = "SystemMarketEventMarketMismatchError"
  }
}
