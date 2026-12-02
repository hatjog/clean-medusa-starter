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

/** Upper bound of one page; a larger request is CLAMPED, never refused. */
export const VENDOR_PANEL_MAX_LIMIT = 1000

/**
 * Parse `offset`/`limit`; `null` = malformed (caller answers 400).
 *
 * A well-formed limit above {@link VENDOR_PANEL_MAX_LIMIT} is clamped to it
 * (review 10.3 R-2): the panel's user list always asks for `limit: 9999`
 * ("show everyone") and throws on any error, so refusing it with 400 broke the
 * Users screen. The effective limit is echoed in the response.
 */
export function parsePagination(
  query: Record<string, unknown> | undefined,
  defaults: Pagination = { offset: 0, limit: 20 },
): Pagination | null {
  const rawOffset = query?.offset
  const rawLimit = query?.limit
  const offset = rawOffset === undefined || rawOffset === "" ? defaults.offset : Number(rawOffset)
  const limit = rawLimit === undefined || rawLimit === "" ? defaults.limit : Number(rawLimit)
  if (!Number.isSafeInteger(offset) || offset < 0) return null
  if (!Number.isSafeInteger(limit) || limit < 1) return null
  return { offset, limit: Math.min(limit, VENDOR_PANEL_MAX_LIMIT) }
}

export type VendorPanelPolicy = { resource: string; operation: string }

/**
 * RBAC policies of the GP panel routes (review 10.3 R-7), registered as
 * `policies` entries in `api/middlewares.ts` and enforced by the framework's
 * `wrapWithPoliciesCheck` (rbac is on by default under `withMercur`) exactly as
 * core 2.1.1 enforces them on its own vendor routes. Equivalents:
 *  - `/vendor/members` = core `GET /vendor/sellers/:id/members`
 *    -> `seller:read` + `seller_member:read`;
 *  - seller-scoped reads (customer groups, notifications, onboarding, reviews)
 *    = core `GET /vendor/sellers/:id` -> `seller:read`;
 *  - creating a seller-attributed customer group -> `seller:update`
 *    (core `POST /vendor/sellers/:id`).
 * `/vendor/me` (core `/vendor/members/me`) and `/vendor/product-collections`
 * (core `/vendor/collections`) carry NO policy in core, so none here either.
 * Only resources core itself registers (`seller`, `seller_member`) are used:
 * a policy key that no role can hold would lock out even the administrator.
 */
export const VENDOR_PANEL_ROUTE_POLICIES: ReadonlyArray<{
  method: "GET" | "POST" | "DELETE"
  matcher: string
  policies: readonly VendorPanelPolicy[]
}> = Object.freeze([
  { method: "GET", matcher: "/vendor/members", policies: [{ resource: "seller", operation: "read" }, { resource: "seller_member", operation: "read" }] },
  { method: "GET", matcher: "/vendor/customer-groups", policies: [{ resource: "seller", operation: "read" }] },
  { method: "POST", matcher: "/vendor/customer-groups", policies: [{ resource: "seller", operation: "update" }] },
  { method: "GET", matcher: "/vendor/customer-groups/:id", policies: [{ resource: "seller", operation: "read" }] },
  { method: "POST", matcher: "/vendor/customer-groups/:id", policies: [{ resource: "seller", operation: "update" }] },
  { method: "DELETE", matcher: "/vendor/customer-groups/:id", policies: [{ resource: "seller", operation: "update" }] },
  { method: "POST", matcher: "/vendor/customer-groups/:id/customers", policies: [{ resource: "seller", operation: "update" }] },
  { method: "GET", matcher: "/vendor/notifications", policies: [{ resource: "seller", operation: "read" }] },
  { method: "GET", matcher: "/vendor/sellers/me/onboarding", policies: [{ resource: "seller", operation: "read" }] },
  { method: "POST", matcher: "/vendor/sellers/me/onboarding", policies: [{ resource: "seller", operation: "read" }] },
  { method: "GET", matcher: "/vendor/sellers/me/reviews", policies: [{ resource: "seller", operation: "read" }] },
])

/**
 * Run a panel route handler inside the authenticated seller's market. Answers
 * 401/409 itself; `work` runs only with a verified seller and a matching
 * market context.
 *
 * The identity is passed EXPLICITLY by the route as `req.seller_context`
 * (set by Mercur's `ensureSellerMiddleware` after the membership check): the
 * route module itself names its transport, which is what
 * `assert_auth_transport.py` verifies for a `mercur-seller-context` exemption
 * (review 10.3 R-1).
 */
export async function withVendorPanelMarket(
  req: MedusaRequest,
  res: MedusaResponse,
  sellerContext: VendorPanelRequest["seller_context"],
  work: (scope: VendorPanelScope) => Promise<void>,
): Promise<void> {
  const request = req as VendorPanelRequest
  const sellerId = sellerContext?.seller_id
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
  res.status(400).json({ message: "offset must be a non-negative integer and limit a positive integer" })
}
