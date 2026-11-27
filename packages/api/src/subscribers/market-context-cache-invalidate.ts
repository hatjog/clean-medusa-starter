import type { SubscriberArgs, SubscriberConfig } from "@medusajs/framework";
import { marketContextCache } from "../loaders/market-context-cache";

/**
 * v1.17.0 Story 2.8 (AC-3): GP event sent by
 * `lib/market-context-map-invalidate-emit.ts` (sender exposed as the
 * `emitInvalidate` dependency of the channel -> market rebind guard). The sender
 * has NO production caller yet: the guard itself is not wired into any sync path
 * (DW-15-467), so in runtime only `sales-channel.*` events reach this subscriber.
 * Delivery is one worker per event (DW-15-466), not every instance.
 */
import { MARKET_CONTEXT_MAP_INVALIDATE_EVENT } from "../lib/market-context-map-invalidate-emit";

export { MARKET_CONTEXT_MAP_INVALIDATE_EVENT };

export const MARKET_CONTEXT_MAP_INVALIDATE_EVENTS = [
  "sales-channel.created",
  "sales-channel.updated",
  "sales-channel.deleted",
  MARKET_CONTEXT_MAP_INVALIDATE_EVENT,
] as const;

export default async function marketContextCacheInvalidateHandler(
  _event: SubscriberArgs
) {
  marketContextCache.invalidate();
}

export const config: SubscriberConfig = {
  event: [...MARKET_CONTEXT_MAP_INVALIDATE_EVENTS],
};
