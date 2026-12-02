import { Module, MedusaService, model } from "@medusajs/framework/utils"

// GP owns this link; customer_group remains owned by Medusa. PO §57(a).
export const SellerCustomerGroup = model.define("gp_seller_customer_group", {
  id: model.id({ prefix: "gpscg" }).primaryKey(),
  seller_id: model.text(),
  customer_group_id: model.text(),
  market_id: model.text(),
}).indexes([
  { on: ["customer_group_id"], unique: true, where: "deleted_at IS NULL" },
  { on: ["seller_id", "market_id"] },
])

class VendorCustomerGroupsService extends MedusaService({ SellerCustomerGroup }) {}

export default Module("vendor_customer_groups", { service: VendorCustomerGroupsService })
