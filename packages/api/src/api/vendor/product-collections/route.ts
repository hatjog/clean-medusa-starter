/**
 * GET /vendor/product-collections — GP route (v1.17.0 Story 10.3, DW-15-172,
 * PO D-24/D-25). Adapter over core 2.1.1 `/vendor/collections`, answered under
 * the panel's path and shape (`product_collections`), inside the seller's
 * market.
 *
 * Review 10.3 R-6: the query contract is core's — `api/middlewares.ts` runs
 * core's own `validateAndTransformQuery(VendorGetCollectionsParams,
 * listTransformQueryConfig)` on this path, so `q`, `order`, `created_at`,
 * `updated_at`, `fields` and paging arrive as `req.queryConfig` /
 * `req.filterableFields` exactly as on the core route; `*products` is answered
 * with core's `wrapCollectionsWithProducts` (only THIS seller's products).
 * Transport: `mercur-seller-context` (identity = `req.seller_context`).
 */
import type { MedusaResponse } from "@medusajs/framework/http"
import { ContainerRegistrationKeys } from "@medusajs/framework/utils"

import { requireMercurServerModule } from "../../../lib/mercur-module-loader"
import { type VendorPanelRequest, withVendorPanelMarket } from "../../../lib/vendor-panel-route"

type CollectionsHelpers = {
  wrapCollectionsWithProducts: (collections: unknown[], req: unknown) => Promise<void>
}

type CollectionsRequest = VendorPanelRequest & {
  queryConfig?: { fields?: string[]; pagination?: { skip?: number; take?: number; order?: Record<string, string> } }
  filterableFields?: Record<string, unknown>
}

export const DEFAULT_COLLECTION_FIELDS = ["id", "title", "handle", "created_at", "updated_at", "metadata"]

export const GET = async (req: CollectionsRequest, res: MedusaResponse): Promise<void> =>
  withVendorPanelMarket(req, res, req.seller_context, async ({ marketId }) => {
    const fields = req.queryConfig?.fields?.length ? req.queryConfig.fields : DEFAULT_COLLECTION_FIELDS
    const pagination = req.queryConfig?.pagination ?? { skip: 0, take: 10 }
    const withProducts = fields.some((f) => f.includes("products"))
    const query = req.scope.resolve(ContainerRegistrationKeys.QUERY)
    const { data, metadata } = await query.graph({
      entity: "product_collection",
      fields: fields.filter((f) => !f.includes("products")),
      filters: req.filterableFields ?? {},
      pagination,
    })
    if (withProducts) {
      const helpers = requireMercurServerModule<CollectionsHelpers>("core", "api", "vendor", "collections", "helpers.js")
      await helpers.wrapCollectionsWithProducts(data as unknown[], req)
    }
    res.json({
      product_collections: data,
      count: metadata?.count ?? data.length,
      offset: metadata?.skip ?? pagination.skip ?? 0,
      limit: metadata?.take ?? pagination.take ?? 0,
      market_id: marketId,
    })
  })
