/** GP override: core customer authorization with seller-owned group projection (PO 57(a)). */
import type { MedusaResponse } from "@medusajs/framework/http"
import { withVendorPanelMarket, type VendorPanelRequest } from "../../../../lib/vendor-panel-route"
import { vendorCustomerProjection } from "../../../../lib/vendor-customer-projections"

export const GET = async (req: VendorPanelRequest, res: MedusaResponse): Promise<void> =>
  withVendorPanelMarket(req, res, req.seller_context, (scope) => vendorCustomerProjection(req, res, scope, true))
