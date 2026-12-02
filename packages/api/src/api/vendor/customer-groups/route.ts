/** GP panel groups: link ownership (PO §57(a)); technical names scoped per seller. */
import type { MedusaResponse } from "@medusajs/framework/http"
import { ContainerRegistrationKeys } from "@medusajs/framework/utils"
import type { Knex } from "knex"
import { createVendorCustomerGroupWorkflow } from "../../../workflows/customer-groups/create-vendor-customer-group"
import { GROUP_SCOPE_SQL, groupBody, groupConflict, publicGroup, technicalGroupName, type GroupRow } from "../../../lib/vendor-customer-groups"
import {
  type VendorPanelRequest, VENDOR_PANEL_MAX_LIMIT, badPagination, parsePagination, withVendorPanelMarket,
} from "../../../lib/vendor-panel-route"

export const GET = async (req: VendorPanelRequest, res: MedusaResponse): Promise<void> => {
  const page = parsePagination(req.query as Record<string, unknown>, { offset: 0, limit: VENDOR_PANEL_MAX_LIMIT })
  if (!page) return badPagination(res)
  return withVendorPanelMarket(req, res, req.seller_context, async ({ sellerId, marketId }) => {
    const db = req.scope.resolve(ContainerRegistrationKeys.PG_CONNECTION) as Knex
    const [list, total] = await Promise.all([
      db.raw(`SELECT g.* ${GROUP_SCOPE_SQL} ORDER BY g.created_at DESC, g.id ASC LIMIT ? OFFSET ?`, [sellerId, marketId, page.limit, page.offset]),
      db.raw(`SELECT COUNT(*)::int AS count ${GROUP_SCOPE_SQL}`, [sellerId, marketId]),
    ])
    res.json({
      customer_groups: (list.rows as GroupRow[]).map((g) => ({ customer_group_id: g.id, customer_group: publicGroup(g, sellerId) })),
      count: Number(total.rows[0]?.count ?? 0), offset: page.offset, limit: page.limit, market_id: marketId,
    })
  })
}

export const POST = async (req: VendorPanelRequest, res: MedusaResponse): Promise<void> => {
  const body = groupBody(req.body, true)
  if (!body) {
    res.status(400).json({ message: "name (1..255 chars) is required; metadata must be an object" })
    return
  }
  return withVendorPanelMarket(req, res, req.seller_context, async ({ sellerId, memberId, marketId }) => {
    try {
      const { result } = await createVendorCustomerGroupWorkflow(req.scope).run({
        input: { sellerId, marketId, name: technicalGroupName(sellerId, body.name!), metadata: body.metadata ?? {}, created_by: memberId ?? undefined },
      })
      res.status(201).json({ customer_group: publicGroup(result as unknown as GroupRow, sellerId), market_id: marketId })
    } catch (error) {
      groupConflict(error, res, body.name!)
    }
  })
}
