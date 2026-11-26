/**
 * store-key-market-context-hook.ts
 *
 * v1.17.0 Story 2.2 (FR-1a, AD-52, ADR-251 Decyzja pkt 2 i 4, DW-15-385).
 *
 * The local pnpm patch of `@medusajs/framework@2.14.2`
 * (`patches/@medusajs__framework@2.14.2.patch`) makes
 * `ApiLoader._applyStorePublishableKeyMiddleware` wrap the core
 * `ensurePublishableApiKeyMiddleware` with the hook registered in
 * `ApiLoader.__gpStoreKeyContextHook` — BEFORE the `traceMiddleware` branching.
 *
 * Why: the core middleware reads `api_key` through `query.graph` without a market
 * context. Under the installed RLS pool hook that read is denied
 * (`missing_market_context`), so `/store/*` answered 500 from the second request.
 * The hook resolves the market first and runs the core middleware INSIDE
 * `marketContextStorage`, so the core read carries `market_id` and `instance_id`.
 *
 * Resolution uses ONLY the existing named exceptions of ADR-250:
 *   - key -> sales channels: `readPublishableKeySalesChannelsWithoutMarketContext`,
 *   - sales channel -> market: `marketContextCache` (`readSalesChannelMarketMapWithoutMarketContext`).
 * No new hook exception and no new SQL text (SM-C5).
 *
 * The core rule (`revoked_at`, unknown key) stays in the core middleware — the hook
 * does not replace it (ADR-251, rejected alternative).
 */

import { ContainerRegistrationKeys, MedusaError } from "@medusajs/framework/utils"

import { MarketContextMapStaleError, marketContextCache } from "../loaders/market-context-cache"
import { marketContextStorage, resolveRuntimeInstanceId, type MarketContext } from "./market-context"
import { readPublishableKeySalesChannelsWithoutMarketContext } from "./rls-pool-hook"

export const PUBLISHABLE_KEY_HEADER = "x-publishable-api-key"

/** Refusal codes of the hook. A refusal never lets the request run without context. */
export const STORE_KEY_REFUSAL_CODES = {
  unknownKey: "GP_STORE_KEY_UNKNOWN",
  keyWithoutChannel: "GP_STORE_KEY_WITHOUT_SALES_CHANNEL",
  channelWithoutMarket: "GP_STORE_KEY_CHANNEL_WITHOUT_MARKET",
  multiMarket: "GP_STORE_KEY_MULTI_MARKET",
  instanceMissing: "GP_STORE_KEY_INSTANCE_MISSING",
  contextDiverged: "GP_STORE_KEY_CONTEXT_DIVERGED",
  // v1.17.0 Story 2.8 (AC-2): map older than its max age -> refusal, never stale serve.
  marketMapStale: "GP_STORE_KEY_MARKET_MAP_STALE",
} as const

export type StoreKeyRefusalCode =
  (typeof STORE_KEY_REFUSAL_CODES)[keyof typeof STORE_KEY_REFUSAL_CODES]

export class StoreKeyMarketContextError extends MedusaError {
  readonly gpCode: StoreKeyRefusalCode

  constructor(gpCode: StoreKeyRefusalCode, detail: string) {
    super(MedusaError.Types.NOT_ALLOWED, `${gpCode}: ${detail}`, gpCode)
    this.gpCode = gpCode
  }
}

type Next = (error?: unknown) => void
type StoreRequest = {
  get?: (name: string) => string | undefined
  headers?: Record<string, string | string[] | undefined>
  scope: { resolve: (key: string) => unknown }
  publishable_key_context?: { key?: string; sales_channel_ids?: string[] }
}
export type CoreMiddleware = (req: any, res: any, next: Next) => unknown
export type WrappedMiddleware = (req: any, res: any, next: Next) => Promise<void>

export type StoreKeyHookDeps = {
  readKeySalesChannels: (
    scope: StoreRequest["scope"],
    token: string,
  ) => Promise<Array<{ sales_channel_id: string | null }>>
  ensureMarketMapLoaded: (scope: StoreRequest["scope"]) => Promise<void>
  marketOfChannel: (salesChannelId: string) => string | null
  resolveInstanceId: () => string | null
  runInMarketContext: <T>(context: MarketContext, fn: () => T) => T
}

export const defaultStoreKeyHookDeps: StoreKeyHookDeps = {
  readKeySalesChannels: async (scope, token) =>
    readPublishableKeySalesChannelsWithoutMarketContext(
      scope.resolve(ContainerRegistrationKeys.PG_CONNECTION) as Parameters<
        typeof readPublishableKeySalesChannelsWithoutMarketContext
      >[0],
      token,
    ),
  ensureMarketMapLoaded: async (scope) =>
    marketContextCache.ensureLoaded(scope as Parameters<typeof marketContextCache.ensureLoaded>[0]),
  marketOfChannel: (salesChannelId) => marketContextCache.get(salesChannelId),
  resolveInstanceId: () => resolveRuntimeInstanceId(),
  runInMarketContext: (context, fn) => marketContextStorage.run(context, fn),
}

function readPublishableKey(req: StoreRequest): string | null {
  const fromGetter = typeof req.get === "function" ? req.get(PUBLISHABLE_KEY_HEADER) : undefined
  const raw = fromGetter ?? req.headers?.[PUBLISHABLE_KEY_HEADER] ?? null
  const value = Array.isArray(raw) ? raw[0] : raw
  return typeof value === "string" && value.trim() !== "" ? value : null
}

function sameSet(left: readonly string[], right: readonly string[]): boolean {
  const a = new Set(left)
  const b = new Set(right)
  if (a.size !== b.size) return false
  for (const item of a) if (!b.has(item)) return false
  return true
}

/**
 * Builds the hook: `(coreMiddleware) => wrappedMiddleware`. The patched
 * `ApiLoader` calls it once per `load()` with the core middleware.
 */
export function createStoreKeyMarketContextHook(deps: StoreKeyHookDeps = defaultStoreKeyHookDeps) {
  return function storeKeyMarketContextHook(core: CoreMiddleware): WrappedMiddleware {
    return async function gpStoreKeyMarketContext(req: StoreRequest, res: unknown, next: Next) {
      const token = readPublishableKey(req)
      // KU-52.13: no header -> straight to the core, no read through the exception.
      if (!token) {
        await core(req, res, next)
        return
      }

      let channels: string[]
      let marketId: string
      let instanceId: string
      try {
        const rows = await deps.readKeySalesChannels(req.scope, token)
        if (!rows.length) {
          throw new StoreKeyMarketContextError(
            STORE_KEY_REFUSAL_CODES.unknownKey,
            "A valid publishable key is required to proceed with the request",
          )
        }
        channels = [
          ...new Set(
            rows
              .map((row) => row.sales_channel_id)
              .filter((id): id is string => typeof id === "string" && id !== ""),
          ),
        ].sort() // deterministic `sales_channel_id` (the exception SQL has no ORDER BY; SQL text unchanged)
        if (!channels.length) {
          throw new StoreKeyMarketContextError(
            STORE_KEY_REFUSAL_CODES.keyWithoutChannel,
            "publishable key has no sales channel",
          )
        }

        try {
          await deps.ensureMarketMapLoaded(req.scope)
        } catch (error) {
          if (error instanceof MarketContextMapStaleError) {
            throw new StoreKeyMarketContextError(
              STORE_KEY_REFUSAL_CODES.marketMapStale,
              "market context map exceeded its max age",
            )
          }
          throw error
        }
        const markets = new Set<string>()
        for (const channel of channels) {
          const market = deps.marketOfChannel(channel)
          if (!market) {
            throw new StoreKeyMarketContextError(
              STORE_KEY_REFUSAL_CODES.channelWithoutMarket,
              "sales channel of the publishable key has no market",
            )
          }
          markets.add(market)
        }
        if (markets.size !== 1) {
          throw new StoreKeyMarketContextError(
            STORE_KEY_REFUSAL_CODES.multiMarket,
            "publishable key sales channels resolve to more than one market",
          )
        }
        marketId = [...markets][0]

        const instance = deps.resolveInstanceId()
        if (!instance) {
          throw new StoreKeyMarketContextError(
            STORE_KEY_REFUSAL_CODES.instanceMissing,
            "runtime instance id is not configured",
          )
        }
        instanceId = instance
      } catch (error) {
        next(error)
        return
      }

      const context: MarketContext = {
        market_id: marketId,
        instance_id: instanceId,
        sales_channel_id: channels[0],
      }
      const resolvedChannels = channels

      await deps.runInMarketContext(context, async () => {
        await core(req, res, (error?: unknown) => {
          if (error) {
            next(error)
            return
          }
          // KU-52.8: the market was derived from `resolvedChannels`; the core must
          // have produced the same set, otherwise the request would run with a
          // market that does not match its key context.
          const coreChannels = req.publishable_key_context?.sales_channel_ids ?? []
          if (!sameSet(coreChannels, resolvedChannels)) {
            next(
              new StoreKeyMarketContextError(
                STORE_KEY_REFUSAL_CODES.contextDiverged,
                "publishable_key_context.sales_channel_ids differs from the set the market was derived from",
              ),
            )
            return
          }
          next()
        })
      })
    }
  }
}

/** The ONE hook symbol GP registers (idempotent across HMR re-registration). */
export const storeKeyMarketContextHook = createStoreKeyMarketContextHook()
