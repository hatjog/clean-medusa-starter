/**
 * GET /vendor/customer-groups — GP route (v1.17.0 Story 10.3, DW-15-172, PO D-24/D-25).
 * Customer groups are global in Medusa (no seller link in core 2.1.1); the
 * route returns ONLY groups attributed to the authenticated seller through
 * `metadata.seller_id` — an unattributed group is never shown (fail-closed).
 */
import type { MedusaRequest, MedusaResponse } from "@medusajs/framework/http"
import { ContainerRegistrationKeys } from "@medusajs/framework/utils"

import { badPagination, parsePagination, withVendorPanelMarket } from "../../../lib/vendor-panel-route"

type Group = { id: string; metadata?: Record<string, unknown> | null }

export const GET = async (req: MedusaRequest, res: MedusaResponse): Promise<void> => {
  const page = parsePagination(req.query as Record<string, unknown>)
  if (!page) return badPagination(res)
  return withVendorPanelMarket(req, res, async ({ sellerId, marketId }) => {
    const query = req.scope.resolve(ContainerRegistrationKeys.QUERY)
    const { data } = await query.graph({ entity: "customer_group", fields: ["*"] })
    const own = (data as Group[])
      .filter((g) => g.metadata?.seller_id === sellerId)
      .sort((a, b) => String(a.id).localeCompare(String(b.id)))
    res.json({
      customer_groups: own.slice(page.offset, page.offset + page.limit),
      count: own.length,
      offset: page.offset,
      limit: page.limit,
      market_id: marketId,
    })
  })
}
