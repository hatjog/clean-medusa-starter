/**
 * vendor-panel-route — shared carrier of the seven GP `/vendor/*` panel routes
 * (v1.17.0 Story 10.3, FR-37 T2, AD-74, DW-15-172, DW-15-264).
 *
 * The vendor panel calls seven routes that `@mercurjs/core@2.1.1` does not
 * serve (`/vendor/me`, `/vendor/members`, `/vendor/notifications`,
 * `/vendor/customer-groups`, `/vendor/product-collections`,
 * `/vendor/sellers/me/onboarding`, `/vendor/sellers/me/reviews`). PO decision
 * 2026-11-22 (PRD §16 D-24/D-25): each one gets a route on the GP side.
 *
 * Every such handler runs through {@link withVendorPanelMarket}:
 *  - identity: `req.seller_context.seller_id`, set by Mercur's
 *    `ensureSellerMiddleware` AFTER the membership check (never a raw header);
 *  - market: the class `vendor` carrier (Story 3.4, `middlewares/vendor.ts`)
 *    must already have opened a market context; the seller's own market is
 *    resolved again (`runInVendorSellerMarketContext`, ADR-241) and must be the
 *    SAME market — a mismatch (carrier of market A, seller of market B) is
 *    refused with 409 before any read (NFR-3 negative control);
 *  - no context -> 409 `GP_VENDOR_MARKET_CONTEXT_REQUIRED`, no read happens.
 *
 * The response of every route carries `market_id`, so the panel (and the
 * smoke harness) can see which market answered.
 *
 * @module lib/vendor-panel-route
 */
import type { MedusaRequest, MedusaResponse } from "@medusajs/framework/http"

import { marketContextStorage } from "./market-context"
import type { RequestWithSellerContext } from "./vendor-seller-context"
import { runInVendorSellerMarketContext } from "./vendor-seller-market-context"

/** Same code as the class `vendor` guard (`middlewares/vendor.ts`). */
export const VENDOR_PANEL_MARKET_CONTEXT_REQUIRED = "GP_VENDOR_MARKET_CONTEXT_REQUIRED"
/** Carrier market differs from the authenticated seller's market. */
export const VENDOR_PANEL_MARKET_MISMATCH = "GP_VENDOR_MARKET_MISMATCH"

/** Closed population of the seven GP panel routes (DW-15-172). */
export const VENDOR_PANEL_GP_ROUTES = Object.freeze([
  "/vendor/me",
  "/vendor/members",
  "/vendor/notifications",
  "/vendor/customer-groups",
  "/vendor/product-collections",
  "/vendor/sellers/me/onboarding",
  "/vendor/sellers/me/reviews",
] as const)

export type VendorPanelRequest = RequestWithSellerContext & {
  auth_context?: { actor_id?: string; actor_type?: string }
}

export type VendorPanelScope = {
  sellerId: string
  memberId: string | null
  marketId: string
}

export type Pagination = { offset: number; limit: number }

/** Parse `offset`/`limit`; `null` = invalid (caller answers 400). */
export function parsePagination(
  query: Record<string, unknown> | undefined,
  defaults: Pagination = { offset: 0, limit: 20 },
): Pagination | null {
  const rawOffset = query?.offset
  const rawLimit = query?.limit
  const offset = rawOffset === undefined || rawOffset === "" ? defaults.offset : Number(rawOffset)
  const limit = rawLimit === undefined || rawLimit === "" ? defaults.limit : Number(rawLimit)
  if (!Number.isSafeInteger(offset) || offset < 0) return null
  if (!Number.isSafeInteger(limit) || limit < 1 || limit > 1000) return null
  return { offset, limit }
}

/**
 * Run a panel route handler inside the authenticated seller's market. Answers
 * 401/409 itself; `work` runs only with a verified seller and a matching
 * market context.
 */
export async function withVendorPanelMarket(
  req: MedusaRequest,
  res: MedusaResponse,
  work: (scope: VendorPanelScope) => Promise<void>,
): Promise<void> {
  const request = req as VendorPanelRequest
  const sellerId = request.seller_context?.seller_id
  if (!sellerId) {
    res.status(401).json({ code: "UNAUTHORIZED", message: "Seller context not present" })
    return
  }
  const carrierMarket = marketContextStorage.getStore()?.market_id
  if (!carrierMarket) {
    res.status(409).json({
      code: VENDOR_PANEL_MARKET_CONTEXT_REQUIRED,
      message: "/vendor/* panel route without market context",
    })
    return
  }
  await runInVendorSellerMarketContext(request, res, sellerId, async (sellerMarket) => {
    if (sellerMarket !== carrierMarket) {
      res.status(409).json({
        code: VENDOR_PANEL_MARKET_MISMATCH,
        message: "seller market differs from the request market context",
      })
      return
    }
    await work({
      sellerId,
      memberId: request.auth_context?.actor_id ?? null,
      marketId: sellerMarket,
    })
  })
}

export function badPagination(res: MedusaResponse): void {
  res.status(400).json({ message: "offset and limit must be valid pagination integers (limit 1..1000)" })
}
