/**
 * GET /vendor/members — GP route (v1.17.0 Story 10.3, DW-15-172, PO D-24/D-25).
 * Adapter over core 2.1.1 `/vendor/sellers/:id/members`: members of the
 * authenticated seller only, inside the seller's market. RBAC: the same
 * policies as the core route (`seller:read` + `seller_member:read`), declared
 * in `VENDOR_PANEL_ROUTE_POLICIES` and enforced in `api/middlewares.ts`.
 * The panel's Users screen always asks for `limit: 9999`; the limit is clamped
 * to `VENDOR_PANEL_MAX_LIMIT`, never refused (review 10.3 R-2).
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
      entity: "seller_member",
      fields: ["id", "seller_id", "role_id", "member.*"],
      filters: { seller_id: sellerId },
      pagination: { skip: page.offset, take: page.limit },
    })
    const rows = data as Array<{ member?: Record<string, unknown> | null; role_id?: string | null }>
    const members = rows.filter((r) => r.member).map((r) => ({ ...r.member, role_id: r.role_id ?? null }))
    res.json({ members, count: metadata?.count ?? members.length, offset: page.offset, limit: page.limit, market_id: marketId })
  })
}
