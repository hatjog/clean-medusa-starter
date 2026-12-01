/**
 * GET /vendor/product-collections — GP route (v1.17.0 Story 10.3, DW-15-172,
 * PO D-24/D-25). Adapter over core 2.1.1 `/vendor/collections` (collections
 * are a shared catalogue, as in core), answered under the panel's path and
 * shape (`product_collections`), inside the seller's market.
 */
import type { MedusaRequest, MedusaResponse } from "@medusajs/framework/http"
import { ContainerRegistrationKeys } from "@medusajs/framework/utils"

import { badPagination, parsePagination, withVendorPanelMarket } from "../../../lib/vendor-panel-route"

export const GET = async (req: MedusaRequest, res: MedusaResponse): Promise<void> => {
  const page = parsePagination(req.query as Record<string, unknown>)
  if (!page) return badPagination(res)
  return withVendorPanelMarket(req, res, async ({ marketId }) => {
    const query = req.scope.resolve(ContainerRegistrationKeys.QUERY)
    const { data, metadata } = await query.graph({
      entity: "product_collection",
      fields: ["id", "title", "handle", "metadata", "created_at", "updated_at"],
      pagination: { skip: page.offset, take: page.limit },
    })
    res.json({ product_collections: data, count: metadata?.count ?? data.length, offset: page.offset, limit: page.limit, market_id: marketId })
  })
}
