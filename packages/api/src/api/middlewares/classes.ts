/**
 * v1.17.0 Story 3.1: the ordered list of middleware class modules glued by
 * `api/middlewares.ts`. A FR-2 story appends ONE line (its own module).
 * Inline routes still in `api/middlewares.ts` migrate under DW-15-475.
 */
import type { ClassRouteModule } from "./compose-class-routes";
import { observationRoutes } from "./observation";
import { vendorRoutes } from "./vendor";
import { adminCoreRoutes } from "./admin-core";
import { closedCoreRoutes } from "./closed-core";
import { vendorPanelRoutesModule } from "./vendor-panel-routes";

export const CLASS_ROUTE_MODULES: readonly ClassRouteModule[] = [observationRoutes, adminCoreRoutes, vendorRoutes, vendorPanelRoutesModule, closedCoreRoutes];
