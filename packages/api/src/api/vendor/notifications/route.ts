/**
 * GET /vendor/notifications — GP route (v1.17.0 Story 10.3, DW-15-172, PO D-24/D-25).
 * Notifications addressed to the authenticated seller (`receiver_id`), inside
 * the seller's market. RBAC `seller:read` (`VENDOR_PANEL_ROUTE_POLICIES`).
 * Transport: `mercur-seller-context` (identity = `req.seller_context`).
 */
import type { MedusaResponse } from "@medusajs/framework/http"
import { ContainerRegistrationKeys } from "@medusajs/framework/utils"

import {
  type VendorPanelRequest,
  badPagination,
  parsePagination,
  withVendorPanelMarket,
} from "../../../lib/vendor-panel-route"

export const GET = async (req: VendorPanelRequest, res: MedusaResponse): Promise<void> => {
  const page = parsePagination(req.query as Record<string, unknown>)
  if (!page) return badPagination(res)
  return withVendorPanelMarket(req, res, req.seller_context, async ({ sellerId, marketId }) => {
    const query = req.scope.resolve(ContainerRegistrationKeys.QUERY)
    const { data, metadata } = await query.graph({
      entity: "notification",
      fields: ["*"],
      filters: { receiver_id: sellerId },
      pagination: { skip: page.offset, take: page.limit, order: { created_at: "DESC" } },
    })
    res.json({ notifications: data, count: metadata?.count ?? data.length, offset: page.offset, limit: page.limit, market_id: marketId })
  })
}
