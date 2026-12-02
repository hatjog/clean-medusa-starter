/**
 * GET /vendor/me — GP route (v1.17.0 Story 10.3, DW-15-172, PO D-24/D-25).
 * Authenticated member of the current seller, inside the seller's market.
 * Transport: `mercur-seller-context` (identity = `req.seller_context`).
 */
import type { MedusaResponse } from "@medusajs/framework/http"
import { ContainerRegistrationKeys } from "@medusajs/framework/utils"

import { type VendorPanelRequest, withVendorPanelMarket } from "../../../lib/vendor-panel-route"

export const GET = async (req: VendorPanelRequest, res: MedusaResponse): Promise<void> =>
  withVendorPanelMarket(req, res, req.seller_context, async ({ sellerId, memberId, marketId }) => {
    if (!memberId) {
      res.status(401).json({ code: "UNAUTHORIZED", message: "Member identity not present" })
      return
    }
    const query = req.scope.resolve(ContainerRegistrationKeys.QUERY)
    const { data } = await query.graph({
      entity: "seller_member",
      fields: ["id", "seller_id", "role_id", "member.*"],
      filters: { seller_id: sellerId, member_id: memberId },
    })
    const row = (data as Array<{ member?: unknown; role_id?: string | null }>)[0]
    if (!row?.member) {
      res.status(404).json({ code: "MEMBER_NOT_FOUND", message: "member not found for this seller" })
      return
    }
    res.json({ member: row.member, role_id: row.role_id ?? null, seller_id: sellerId, market_id: marketId })
  })
