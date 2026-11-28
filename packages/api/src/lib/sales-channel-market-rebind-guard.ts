/**
 * sales-channel-market-rebind-guard.ts
 *
 * v1.17.0 Story 2.8 (FR-1a, AC-4, AD-52 pkt 6-7, ADR-251): the gp-config sync
 * must NOT move a sales channel to another market while the channel still holds
 * entitlements or carts of its source market. The refusal carries a code and the
 * channel -> market map stays unchanged (no update, no invalidation event).
 *
 * Counters are injected (the caller runs them in its own system context); this
 * module adds no SQL text and no RLS hook exception (SM-C5).
 */

export const SALES_CHANNEL_REBIND_REFUSED = "GP_SALES_CHANNEL_REBIND_REFUSED" as const

export class SalesChannelRebindRefusedError extends Error {
  readonly gpCode = SALES_CHANNEL_REBIND_REFUSED
  readonly detail: RebindDecision

  constructor(detail: RebindDecision) {
    super(
      `${SALES_CHANNEL_REBIND_REFUSED}: sales channel ${detail.salesChannelId} still has ` +
        `${detail.entitlements} entitlement(s) and ${detail.carts} cart(s) of market ` +
        `${detail.fromMarket}; rebind to ${detail.toMarket} refused`,
    )
    this.name = "SalesChannelRebindRefusedError"
    this.detail = detail
  }
}

export type RebindDecision = {
  salesChannelId: string
  fromMarket: string | null
  toMarket: string
  entitlements: number
  carts: number
  action: "noop" | "bind" | "rebind" | "refused"
}

export type RebindDeps = {
  countEntitlements: (salesChannelId: string, marketId: string) => Promise<number>
  countCarts: (salesChannelId: string, marketId: string) => Promise<number>
  applyBinding: (salesChannelId: string, marketId: string) => Promise<void>
  emitInvalidate: () => Promise<void>
}

/**
 * Decides and (when allowed) applies the channel -> market binding.
 * Refusal throws `SalesChannelRebindRefusedError` BEFORE any write.
 */
export async function applySalesChannelMarketBinding(
  input: { salesChannelId: string; fromMarket: string | null; toMarket: string },
  deps: RebindDeps,
): Promise<RebindDecision> {
  const { salesChannelId, fromMarket, toMarket } = input
  const base = { salesChannelId, fromMarket, toMarket, entitlements: 0, carts: 0 }
  if (fromMarket === toMarket) return { ...base, action: "noop" }
  if (fromMarket === null) {
    await deps.applyBinding(salesChannelId, toMarket)
    await deps.emitInvalidate()
    return { ...base, action: "bind" }
  }
  const entitlements = await deps.countEntitlements(salesChannelId, fromMarket)
  const carts = await deps.countCarts(salesChannelId, fromMarket)
  if (entitlements > 0 || carts > 0) {
    throw new SalesChannelRebindRefusedError({ ...base, entitlements, carts, action: "refused" })
  }
  await deps.applyBinding(salesChannelId, toMarket)
  await deps.emitInvalidate()
  return { ...base, entitlements, carts, action: "rebind" }
}
