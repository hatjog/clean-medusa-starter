/**
 * GET|POST /vendor/sellers/me/onboarding — GP route (v1.17.0 Story 10.3,
 * DW-15-172, PO D-24/D-25). Onboarding progress of the authenticated seller,
 * computed from the seller and its core links (product-seller,
 * stock-location-seller, seller-payout-account); POST recomputes (the panel
 * calls it after a step).
 *
 * `stripe_connect` comes from the seller's payout account (core 2.1.1
 * `seller-payout-account-link`): true only when the account is `active`
 * (review 10.3 R-4 — no longer a constant `false`).
 *
 * RBAC `seller:read` (`VENDOR_PANEL_ROUTE_POLICIES`).
 * Transport: `mercur-seller-context` (identity = `req.seller_context`).
 */
import type { MedusaResponse } from "@medusajs/framework/http"
import { ContainerRegistrationKeys } from "@medusajs/framework/utils"

import { type VendorPanelRequest, withVendorPanelMarket } from "../../../../../lib/vendor-panel-route"

/** `PayoutAccountStatus.ACTIVE` in `@mercurjs/types`. */
export const PAYOUT_ACCOUNT_ACTIVE = "active"

type SellerRow = {
  id: string
  name?: string | null
  email?: string | null
  products?: unknown[] | null
  stock_locations?: unknown[] | null
  payout_account?: { id?: string; status?: string | null } | null
}

async function answer(req: VendorPanelRequest, res: MedusaResponse): Promise<void> {
  return withVendorPanelMarket(req, res, req.seller_context, async ({ sellerId, marketId }) => {
    const query = req.scope.resolve(ContainerRegistrationKeys.QUERY)
    const { data } = await query.graph({
      entity: "seller",
      fields: ["id", "name", "email", "products.id", "stock_locations.id", "payout_account.id", "payout_account.status"],
      filters: { id: sellerId },
    })
    const seller = (data as SellerRow[])[0]
    if (!seller) {
      res.status(404).json({ code: "SELLER_NOT_FOUND", message: "seller not found" })
      return
    }
    res.json({
      onboarding: {
        seller_id: sellerId,
        store_information: Boolean(seller.name && seller.email),
        products: (seller.products?.length ?? 0) > 0,
        locations_shipping: (seller.stock_locations?.length ?? 0) > 0,
        stripe_connect: seller.payout_account?.status === PAYOUT_ACCOUNT_ACTIVE,
      },
      market_id: marketId,
    })
  })
}

export const GET = answer
export const POST = answer
