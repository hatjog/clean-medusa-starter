/**
 * v1.17.0 Story 3.1 (AD-53 rule 2): surface-name carrier of the RLS hook
 * observation mode.
 *
 * Fix round 1:
 *  - R-1: when observation mode is REQUESTED (`GP_RLS_HOOK_OBSERVATION_MODE`),
 *    this middleware is the live seat of its start — it lazily installs the
 *    hook through `ensureRlsPoolHook` (KU-53.9 guard first) before the chain
 *    runs. A refused start fails every request (sticky), it never serves.
 *  - R-2/R-4: the name is the ROUTE TEMPLATE built from `req.originalUrl`
 *    (Express strips the mount path from `req.path` under `app.use`), never
 *    the concrete path with codes or tokens.
 *  - R-5: `/webhooks/*`, `/v1/*` and `/security-gates/*` are carried too.
 */
import type { MedusaNextFunction, MedusaRequest, MedusaResponse } from "@medusajs/framework/http";
import { ContainerRegistrationKeys } from "@medusajs/framework/utils";

import { ensureRlsPoolHook } from "../../lib/rls-observation-mode";
import { isRlsObservationModeRequested } from "../../lib/rls-observation-env";
import { runWithObservedSurface, type HookLogger } from "../../lib/rls-pool-hook";
import { routeTemplateFor } from "../../lib/runtime-surface-registry";
import type { ClassRouteModule } from "./compose-class-routes";

export const OBSERVED_SURFACE_PREFIXES = [
  "/store/*",
  "/admin/*",
  "/vendor/*",
  "/auth/*",
  "/hooks/*",
  "/webhooks/*",
  "/v1/*",
  "/security-gates/*",
] as const;

export function observedSurfaceName(req: MedusaRequest): string {
  const r = req as unknown as { method?: string; originalUrl?: string; baseUrl?: string; path?: string; url?: string };
  const url = r.originalUrl ?? `${r.baseUrl ?? ""}${r.url ?? r.path ?? ""}`;
  return routeTemplateFor(r.method, url);
}

function resolve<T>(req: MedusaRequest, key: string): T | undefined {
  try {
    return (req as unknown as { scope?: { resolve(k: string): T } }).scope?.resolve(key);
  } catch {
    return undefined;
  }
}

export function observedSurfaceMiddleware(
  req: MedusaRequest,
  _res: MedusaResponse,
  next: MedusaNextFunction
): void | Promise<void> {
  if (!isRlsObservationModeRequested(process.env)) {
    next();
    return;
  }
  return ensureRlsPoolHook(
    resolve(req, ContainerRegistrationKeys.PG_CONNECTION),
    resolve<HookLogger>(req, ContainerRegistrationKeys.LOGGER),
    process.env
  ).then(
    () => runWithObservedSurface(observedSurfaceName(req), () => next()),
    (error) => next(error)
  );
}

export const observationRoutes: ClassRouteModule = {
  className: "observation",
  routes: OBSERVED_SURFACE_PREFIXES.map((matcher) => ({
    matcher,
    middlewares: [observedSurfaceMiddleware],
  })),
};
