/**
 * market-context-map-invalidate-emit.ts
 *
 * v1.17.0 Story 2.8 fix R-1 (AC-3, AD-52 pkt 7, ADR-251): the sender of the GP
 * event `gp.market_context_map.invalidate`. It is the `emitInvalidate` dependency
 * of `applySalesChannelMarketBinding` (the channel -> market rebind guard): after
 * a binding change the local cache is invalidated at once and the event goes to
 * the Medusa event bus, where `subscribers/market-context-cache-invalidate.ts`
 * invalidates the cache of the instance that consumes it.
 *
 * Named limitation (DW-15-466): the Medusa event bus (Redis/BullMQ) delivers an
 * event to ONE worker, not to every instance. Other instances converge through
 * the periodic refresh (TTL 60 s) and never serve a map older than the maximum
 * age (AC-2). Fan-out to every instance is not delivered here.
 */

export const MARKET_CONTEXT_MAP_INVALIDATE_EVENT = "gp.market_context_map.invalidate" as const

export type EventBusLike = {
  emit?: (message: { name: string; data: Record<string, unknown> }) => Promise<unknown>
}

export type InvalidateTarget = { invalidate: () => void }

/**
 * Builds the `emitInvalidate` dependency. A missing bus is an error (no silent
 * skip): the caller already committed the binding and must learn the event did
 * not leave the process.
 */
export function createMarketContextMapInvalidateEmitter(deps: {
  eventBus: EventBusLike | undefined
  cache: InvalidateTarget
  reason?: string
}): () => Promise<void> {
  return async () => {
    deps.cache.invalidate()
    if (!deps.eventBus || typeof deps.eventBus.emit !== "function") {
      throw new Error(
        `${MARKET_CONTEXT_MAP_INVALIDATE_EVENT}: event bus unavailable; only the local cache was invalidated`,
      )
    }
    await deps.eventBus.emit({
      name: MARKET_CONTEXT_MAP_INVALIDATE_EVENT,
      data: { reason: deps.reason ?? "sales_channel_market_binding" },
    })
  }
}
