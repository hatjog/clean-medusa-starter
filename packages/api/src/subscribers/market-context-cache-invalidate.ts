import type { SubscriberArgs, SubscriberConfig } from "@medusajs/framework";
import { marketContextCache } from "../loaders/market-context-cache";

/**
 * v1.17.0 Story 2.8 (AC-3): GP event emitted by the gp-config sync after it
 * changes sales channels of a publishable key (or the channel -> market binding).
 */
export const MARKET_CONTEXT_MAP_INVALIDATE_EVENT = "gp.market_context_map.invalidate";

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
