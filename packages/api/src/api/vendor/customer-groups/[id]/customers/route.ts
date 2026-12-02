/** GP batch add/remove. Transport: Mercur req.seller_context; PO §57(a). */
import type { MedusaResponse } from "@medusajs/framework/http"
import { ContainerRegistrationKeys } from "@medusajs/framework/utils"
import { linkCustomersToCustomerGroupWorkflow } from "@medusajs/core-flows"
import type { Knex } from "knex"
import { withVendorPanelMarket, type VendorPanelRequest } from "../../../../../lib/vendor-panel-route"
import { groupNotFound, ownedGroup, publicGroup, sellerGroupCustomers } from "../../../../../lib/vendor-customer-groups"

export const POST = async (req: VendorPanelRequest, res: MedusaResponse): Promise<void> => {
  return withVendorPanelMarket(req, res, req.seller_context, async ({ sellerId, marketId }) => {
    const db = req.scope.resolve(ContainerRegistrationKeys.PG_CONNECTION) as Knex
    const group = await ownedGroup(db, sellerId, marketId, req.params.id)
    if (!group) return groupNotFound(res)
    const body = req.body as { add?: unknown; remove?: unknown } | null
    const validIds = (v: unknown): v is string[] => Array.isArray(v) && v.length <= 1000 && v.every((id) => typeof id === "string" && id.length > 0)
    if (!body || (body.add === undefined && body.remove === undefined)
      || (body.add !== undefined && !validIds(body.add)) || (body.remove !== undefined && !validIds(body.remove))) {
      res.status(400).json({ message: "add/remove must be arrays of customer ids (max 1000)" }); return
    }
    const add = [...new Set((body.add ?? []) as string[])]
    const remove = [...new Set((body.remove ?? []) as string[])]
    const ids = [...new Set([...add, ...remove])]
    const query = req.scope.resolve(ContainerRegistrationKeys.QUERY)
    if (ids.length) {
      const { data } = await query.graph({ entity: "seller_customer", fields: ["customer_id"], filters: { seller_id: sellerId, customer_id: ids } })
      const allowed = new Set(data.map((row: { customer_id: string }) => row.customer_id))
      if (ids.some((id) => !allowed.has(id))) {
        res.status(404).json({ code: "NOT_FOUND", message: "Customer not found" }); return
      }
    }
    await linkCustomersToCustomerGroupWorkflow(req.scope).run({ input: { id: group.id, add, remove } })
    const visibleCustomers = await sellerGroupCustomers(query, group.id, sellerId)
    res.json({ customer_group: { ...publicGroup(group, sellerId), customers: visibleCustomers }, market_id: marketId })
  })
}
