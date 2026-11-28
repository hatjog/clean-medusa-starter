/**
 * alert-delivery-store.ts — v1.17.0 Story 8.1 fix r1 (AD-72, AD-21, KU-72.3).
 *
 * Magazyn `alert_delivery` pod hookiem RLS. Hook (`rls-pool-hook.ts`) odrzuca
 * każde `acquireConnection` bez `market_id` w kontekście, więc job ponowień
 * i alarm przebiegu bez rynku (RUN_FAILED poza `runInSystemMarketContext`)
 * nie dostawały połączenia — odmowa była zamieniana na STORE_UNAVAILABLE,
 * a wiersze `pending` zostawały bez ponowień.
 *
 * Resolver bierze połączenie:
 *  - w bieżącym kontekście rynku, gdy wołający już w nim działa (producent
 *    w `runInSystemMarketContext`);
 *  - inaczej w JAWNYM kontekście systemowym rynku-kotwicy: pierwszy rynek
 *    z `GP_ALERT_DELIVERY_MARKETS` (albo z listy rynków producenta). Tabela
 *    `alert_delivery` jest operacyjna, bez RLS rynku (migracja 8.1), więc
 *    kontekst kotwicy służy wyłącznie przejściu przez hook; job ponowień
 *    obsługuje wszystkie należne wiersze, nie tylko rynku kotwicy.
 *  - brak deklaracji rynków = `SystemMarketContextError` (głośna odmowa AD-21);
 *    wołający (`makeDurableDeliver` / job) zamienia ją na nazwany ERROR.
 */
import type { MedusaContainer } from "@medusajs/framework/types"

import type { DurableStoreHandle, DurableStoreResolver } from "./alert-delivery-durable"
import { marketContextStorage } from "./market-context"
import { acquireFreshPgConnection } from "./payment/stripe-payment-intent-transport"
import { runInSystemMarketContext, type SystemExecutionOrigin } from "./system-market-context"

export const ALERT_DELIVERY_MARKETS_ENV_VAR = "GP_ALERT_DELIVERY_MARKETS" as const

export function parseMarkets(raw: string | undefined): string[] | undefined {
  if (raw === undefined) return undefined
  return raw
    .split(",")
    .map((m) => m.trim())
    .filter((m) => m.length > 0)
}

/** Rynki kotwicy: `GP_ALERT_DELIVERY_MARKETS`, a bez niej lista producenta. */
export function alertStoreAnchorMarkets(
  env: NodeJS.ProcessEnv = process.env,
  fallbackMarkets?: readonly string[] | undefined
): string[] | undefined {
  return parseMarkets(env[ALERT_DELIVERY_MARKETS_ENV_VAR]) ?? (fallbackMarkets ? [...fallbackMarkets] : undefined)
}

export type HookedAlertStoreOptions = {
  origin: SystemExecutionOrigin
  env?: NodeJS.ProcessEnv
  fallbackMarkets?: readonly string[] | undefined
  /** Wstrzykiwane w testach; domyślnie `acquireFreshPgConnection` (hookowany Knex w produkcji). */
  acquire?: (container: MedusaContainer) => Promise<DurableStoreHandle | null>
}

export function hookedAlertStoreResolver(
  container: MedusaContainer,
  opts: HookedAlertStoreOptions
): DurableStoreResolver {
  const acquire =
    opts.acquire ??
    ((c: MedusaContainer) => acquireFreshPgConnection(c as unknown as { resolve: (key: string) => unknown }))
  return async () => {
    if (marketContextStorage.getStore()?.market_id) return acquire(container)
    const markets = alertStoreAnchorMarkets(opts.env ?? process.env, opts.fallbackMarkets)
    const anchor = markets && markets.length > 0 ? [markets[0]] : (markets as string[] | undefined)
    const [handle] = await runInSystemMarketContext(
      { markets: anchor as unknown as readonly string[], origin: opts.origin },
      () => acquire(container)
    )
    return handle ?? null
  }
}
