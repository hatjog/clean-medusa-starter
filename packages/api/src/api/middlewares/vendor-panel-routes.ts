/**
 * Route-level middlewares of the seven GP `/vendor/*` panel routes
 * (v1.17.0 Story 10.3, DW-15-172; review 10.3 R-6, R-7).
 *
 *  - RBAC (R-7): one entry per `VENDOR_PANEL_ROUTE_POLICIES` row carrying
 *    `policies`; the framework wraps the entry with `wrapWithPoliciesCheck`
 *    (rbac on by default under `withMercur`) — the same mechanism core 2.1.1
 *    uses on `/vendor/sellers/:id/members`, so a member whose role lacks the
 *    policy gets 403 before the handler runs.
 *  - Query contract (R-6): `GET /vendor/product-collections` runs core's own
 *    `validateAndTransformQuery(VendorGetCollectionsParams,
 *    listTransformQueryConfig)`, loaded lazily from `@mercurjs/core` so that
 *    importing `api/middlewares.ts` never requires the core build.
 *
 * Registered as the class module `vendor-panel-routes` in `classes.ts`
 * (class routes only via modules — inline ratchet DW-15-475).
 *
 * @module api/middlewares/vendor-panel-routes
 */
import {
  type MedusaNextFunction,
  type MedusaRequest,
  type MedusaResponse,
  type MiddlewareRoute,
  validateAndTransformQuery,
} from "@medusajs/framework/http"

import type { ClassRouteModule } from "./compose-class-routes"
import { requireMercurServerModule } from "../../lib/mercur-module-loader"
import { VENDOR_PANEL_ROUTE_POLICIES } from "../../lib/vendor-panel-route"

type CoreCollectionsValidators = { VendorGetCollectionsParams: unknown }
type CoreCollectionsQueryConfig = { listTransformQueryConfig: Record<string, unknown> }
type Middleware = (req: MedusaRequest, res: MedusaResponse, next: MedusaNextFunction) => unknown

let collectionsQueryMiddleware: Middleware | null = null

/** Core 2.1.1 `/vendor/collections` list validator, built on first use. */
export function coreCollectionsListQueryMiddleware(): Middleware {
  if (!collectionsQueryMiddleware) {
    const { VendorGetCollectionsParams } = requireMercurServerModule<CoreCollectionsValidators>(
      "core", "api", "vendor", "collections", "validators.js",
    )
    const { listTransformQueryConfig } = requireMercurServerModule<CoreCollectionsQueryConfig>(
      "core", "api", "vendor", "collections", "query-config.js",
    )
    collectionsQueryMiddleware = validateAndTransformQuery(
      VendorGetCollectionsParams as never,
      listTransformQueryConfig as never,
    ) as unknown as Middleware
  }
  return collectionsQueryMiddleware
}

export function vendorProductCollectionsQueryMiddleware(
  req: MedusaRequest,
  res: MedusaResponse,
  next: MedusaNextFunction,
): unknown {
  return coreCollectionsListQueryMiddleware()(req, res, next)
}

export const vendorPanelRouteMiddlewares: MiddlewareRoute[] = [
  ...VENDOR_PANEL_ROUTE_POLICIES.map(
    (entry): MiddlewareRoute => ({
      method: [entry.method],
      matcher: entry.matcher,
      policies: entry.policies.map((p) => ({ ...p })),
    }) as unknown as MiddlewareRoute,
  ),
  {
    method: ["GET"],
    matcher: "/vendor/product-collections",
    middlewares: [vendorProductCollectionsQueryMiddleware],
  },
]

export const vendorPanelRoutesModule: ClassRouteModule = {
  className: "vendor-panel-routes",
  routes: vendorPanelRouteMiddlewares,
}
