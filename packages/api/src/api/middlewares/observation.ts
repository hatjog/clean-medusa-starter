/**
 * v1.17.0 Story 3.1 (AD-53 rule 2): surface-name carrier of the RLS hook
 * observation mode. While observation mode is active (only after the KU-53.9
 * guard passed), every HTTP surface runs the rest of its chain inside
 * `runWithObservedSurface("<METHOD> <path>")`, so a context-less acquisition is
 * recorded with the route name. Outside observation mode it is a pass-through.
 */
import type { MedusaNextFunction, MedusaRequest, MedusaResponse } from "@medusajs/framework/http";

import { isRlsObservationModeActive, runWithObservedSurface } from "../../lib/rls-pool-hook";
import type { ClassRouteModule } from "./compose-class-routes";

export const OBSERVED_SURFACE_PREFIXES = ["/store/*", "/admin/*", "/vendor/*", "/auth/*", "/hooks/*"] as const;

export function observedSurfaceName(req: MedusaRequest): string {
  const r = req as unknown as { method?: string; originalUrl?: string; path?: string; url?: string };
  const path = (r.path ?? r.originalUrl ?? r.url ?? "").split("?")[0];
  return `${(r.method ?? "GET").toUpperCase()} ${path}`;
}

export function observedSurfaceMiddleware(
  req: MedusaRequest,
  _res: MedusaResponse,
  next: MedusaNextFunction
): void {
  if (!isRlsObservationModeActive()) {
    next();
    return;
  }
  runWithObservedSurface(observedSurfaceName(req), () => next());
}

export const observationRoutes: ClassRouteModule = {
  className: "observation",
  routes: OBSERVED_SURFACE_PREFIXES.map((matcher) => ({
    matcher,
    middlewares: [observedSurfaceMiddleware],
  })),
};
