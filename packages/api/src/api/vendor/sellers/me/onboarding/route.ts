/**
 * GET|POST /vendor/sellers/me/onboarding — GP route (v1.17.0 Story 10.3,
 * DW-15-172, PO D-24/D-25). Onboarding progress of the authenticated seller,
 * computed from the seller and its core links (product-seller,
 * stock-location-seller); POST recomputes (the panel calls it after a step).
 * `stripe_connect` is false: no vendor PSP onboarding in core 2.1.1.
 */
import type { MedusaRequest, MedusaResponse } from "@medusajs/framework/http"
import { ContainerRegistrationKeys } from "@medusajs/framework/utils"

import { withVendorPanelMarket } from "../../../../../lib/vendor-panel-route"

type SellerRow = {
  id: string
  name?: string | null
  email?: string | null
  products?: unknown[] | null
  stock_locations?: unknown[] | null
}

async function answer(req: MedusaRequest, res: MedusaResponse): Promise<void> {
  return withVendorPanelMarket(req, res, async ({ sellerId, marketId }) => {
    const query = req.scope.resolve(ContainerRegistrationKeys.QUERY)
    const { data } = await query.graph({
      entity: "seller",
      fields: ["id", "name", "email", "products.id", "stock_locations.id"],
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
        stripe_connect: false,
      },
      market_id: marketId,
    })
  })
}

export const GET = answer
export const POST = answer
