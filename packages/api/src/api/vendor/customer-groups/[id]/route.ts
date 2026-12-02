/** GP group detail/write. Transport: Mercur req.seller_context; PO §57(a). */
import type { MedusaResponse } from "@medusajs/framework/http"
import { ContainerRegistrationKeys } from "@medusajs/framework/utils"
import { updateCustomerGroupsWorkflow, deleteCustomerGroupsWorkflow } from "@medusajs/core-flows"
import type { Knex } from "knex"
import { withVendorPanelMarket, type VendorPanelRequest } from "../../../../lib/vendor-panel-route"
import { groupBody, groupConflict, groupNotFound, ownedGroup, publicGroup, sellerGroupCustomers, technicalGroupName, type GroupRow } from "../../../../lib/vendor-customer-groups"

export const GET = async (req: VendorPanelRequest, res: MedusaResponse): Promise<void> => {
  return withVendorPanelMarket(req, res, req.seller_context, async ({ sellerId, marketId }) => {
    const db = req.scope.resolve(ContainerRegistrationKeys.PG_CONNECTION) as Knex
    const group = await ownedGroup(db, sellerId, marketId, req.params.id)
    if (!group) return groupNotFound(res)
    const visibleCustomers = await sellerGroupCustomers(db, group.id, sellerId)
    res.json({ customer_group: { ...publicGroup(group, sellerId), customers: visibleCustomers }, market_id: marketId })
  })
}

export const POST = async (req: VendorPanelRequest, res: MedusaResponse): Promise<void> => {
  return withVendorPanelMarket(req, res, req.seller_context, async ({ sellerId, marketId }) => {
    const db = req.scope.resolve(ContainerRegistrationKeys.PG_CONNECTION) as Knex
    const group = await ownedGroup(db, sellerId, marketId, req.params.id)
    if (!group) return groupNotFound(res)
    const body = groupBody(req.body, false)
    if (!body) { res.status(400).json({ message: "Invalid customer group update" }); return }
    try {
      const { result } = await updateCustomerGroupsWorkflow(req.scope).run({ input: {
        selector: { id: group.id },
        update: { ...body, ...(body.name === undefined ? {} : { name: technicalGroupName(sellerId, body.name) }) },
      } })
      res.json({ customer_group: publicGroup(result[0] as unknown as GroupRow, sellerId), market_id: marketId })
    } catch (error) {
      groupConflict(error, res, body.name ?? publicGroup(group, sellerId).name)
    }
  })
}

export const DELETE = async (req: VendorPanelRequest, res: MedusaResponse): Promise<void> => {
  return withVendorPanelMarket(req, res, req.seller_context, async ({ sellerId, marketId }) => {
    const db = req.scope.resolve(ContainerRegistrationKeys.PG_CONNECTION) as Knex
    const group = await ownedGroup(db, sellerId, marketId, req.params.id)
    if (!group) return groupNotFound(res)
    await deleteCustomerGroupsWorkflow(req.scope).run({ input: { ids: [group.id] } })
    res.json({ id: group.id, object: "customer_group", deleted: true, market_id: marketId })
  })
}
