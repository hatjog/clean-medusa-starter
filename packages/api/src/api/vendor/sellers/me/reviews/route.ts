/**
 * GET /vendor/sellers/me/reviews — GP route (v1.17.0 Story 10.3, DW-15-172,
 * PO D-24/D-25). `@mercurjs/core@2.1.1` has no review module and GP has no
 * review store yet, so the authenticated seller's review list is empty by
 * construction — answered explicitly (`source: "none"`) instead of a router
 * 404, inside the seller's market.
 */
import type { MedusaRequest, MedusaResponse } from "@medusajs/framework/http"

import { badPagination, parsePagination, withVendorPanelMarket } from "../../../../../lib/vendor-panel-route"

export const GET = async (req: MedusaRequest, res: MedusaResponse): Promise<void> => {
  const page = parsePagination(req.query as Record<string, unknown>)
  if (!page) return badPagination(res)
  return withVendorPanelMarket(req, res, async ({ marketId }) => {
    res.json({ reviews: [], count: 0, offset: page.offset, limit: page.limit, source: "none", market_id: marketId })
  })
}
