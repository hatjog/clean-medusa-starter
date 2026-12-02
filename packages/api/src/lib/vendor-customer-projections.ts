import type { MedusaResponse } from "@medusajs/framework/http"
import { ContainerRegistrationKeys } from "@medusajs/framework/utils"
import type { Knex } from "knex"
import { requireMercurServerModule } from "./mercur-module-loader"
import { sellerCustomerGroups } from "./vendor-customer-groups"
import type { VendorPanelRequest, VendorPanelScope } from "./vendor-panel-route"

/** Preserve core validation, customer authorization and pagination; replace unsafe group expansion. */
export async function vendorCustomerProjection(req: VendorPanelRequest, res: MedusaResponse, scope: VendorPanelScope, detail: boolean): Promise<void> {
  const fields = req.queryConfig.fields
  const isGroup = (field: string) => /^(?:\*)?groups(?:\.|$)/.test(field)
  const wantsGroups = fields.some(isGroup)
  const wantsCustomers = fields.some((field) => /^(?:\*)?groups\.(?:\*)?customers(?:\.|$)/.test(field))
  const core = requireMercurServerModule<{ GET: (req: VendorPanelRequest, res: MedusaResponse) => Promise<void> }>(
    "core", "api", "vendor", "customers", ...(detail ? ["[id]"] : []), "route.js",
  )
  let body: any
  // Core json is synchronous. Await its handler before doing asynchronous projection.
  await core.GET({ ...req, queryConfig: { ...req.queryConfig, fields: [...new Set(["id", ...fields.filter((f) => !isGroup(f))])] } } as VendorPanelRequest,
    { json: (value: unknown) => { body = value } } as MedusaResponse)
  const db = req.scope.resolve(ContainerRegistrationKeys.PG_CONNECTION) as Knex
  const project = async (customer: any) => {
    const { groups: _unsafeGroups, ...safeCustomer } = customer
    return { ...safeCustomer, ...(wantsGroups ? {
      groups: await sellerCustomerGroups(db, customer.id, scope.sellerId, scope.marketId, wantsCustomers),
    } : {}) }
  }
  res.json(detail ? { ...body, customer: await project(body.customer) }
    : { ...body, customers: await Promise.all(body.customers.map(project)) })
}
