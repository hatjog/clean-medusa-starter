import { authDedicatedPoolConfigured, authDedicatedRbacMiddleware } from "./auth-dedicated-rbac"
/**
 * v1.17.0 Story 3.3 (AD-79, ADR-253 pkt 1 (a)/(b)) — class `admin-core`.
 *
 * ONE project middleware on `/admin/*`, running after the core router has
 * authenticated the request (`@medusajs/framework` router: bearer / session /
 * api-key on `/admin`). Core admin routes carry no market source, so after the
 * RLS pool hook is installed on boot (ADR-251, Story 3.7) every one of them
 * would be an acquire denial (500). This middleware makes the market explicit:
 *
 *   - no `x-gp-market-id` header            -> 400 `ADMIN_MARKET_HEADER_REQUIRED` (KU-79.1)
 *   - malformed header                      -> 400 `ADMIN_MARKET_HEADER_INVALID`
 *   - market not assigned to the actor      -> 403 `ADMIN_MARKET_FORBIDDEN`       (KU-79.2)
 *   - market assigned                       -> the rest of the chain runs inside
 *                                              the market context of that market
 *
 * The assignment read goes through the named exception
 * `ADMIN_MARKET_ASSIGNMENT_EXCEPTION` (fixed SQL, `lib/rls-pool-hook.ts`).
 * Class `operator` routes (`OPERATOR_ENTRY_MATCHERS`, ADR-268) are not this
 * class: they enter the operator context and are passed through untouched.
 * Requests without an authenticated actor are left to the core router (it
 * either rejected them already or the route is a core unauthenticated one).
 *
 * The class is data in
 * `_bmad-output/releases/v1.17.0/implementation-artifacts/evidence/populacje/sm-1-powierzchnie.d/admin-core.json`;
 * the gate `platform-boot-guards/core-surface-dispositions` compares both.
 */
import type {
  MedusaNextFunction,
  MedusaRequest,
  MedusaResponse,
} from "@medusajs/framework/http"
import { ContainerRegistrationKeys } from "@medusajs/framework/utils"

import { marketContextStorage, resolveRuntimeInstanceId } from "../../lib/market-context"
import { mkdirSync, writeFileSync } from "node:fs"
import { dirname } from "node:path"
import { collectRuntimeSurfaceRegistry, RUNTIME_REGISTRY_SCHEMA, RuntimeRegistryProducerError, type RouterLike, type EventBusLike } from "../../lib/runtime-surface-registry"
import { asValue } from "awilix"
import { Modules, MedusaError, FeatureFlag } from "@medusajs/framework/utils"
import { isRlsPoolHookInstalled, readAuthIdentityWithoutMarketContext, readAuthUserRbacRolesWithoutMarketContext, readAdminMarketAssignmentWithoutMarketContext, readAdminSuperAdminWithoutMarketContext } from "../../lib/rls-pool-hook"
import { OPERATOR_ENTRY_MATCHERS } from "./operator"
import { resolveSystemMarketRoster } from "../../lib/system-market-roster"

type Middleware = (
  req: MedusaRequest,
  res: MedusaResponse,
  next: MedusaNextFunction
) => unknown

export type AdminCoreRouteMiddleware = {
  matcher: string
  method?: Array<"GET" | "POST">
  middlewares: Middleware[]
}

export const ADMIN_CORE_MATCHER = "/admin/*"
export const ADMIN_MARKET_HEADER = "x-gp-market-id"

export const ADMIN_CORE_ERROR_CODES = Object.freeze({
  headerRequired: "ADMIN_MARKET_HEADER_REQUIRED",
  headerInvalid: "ADMIN_MARKET_HEADER_INVALID",
  forbidden: "ADMIN_MARKET_FORBIDDEN",
} as const)

const MARKET_ID_RE = /^[a-z0-9][a-z0-9_-]{0,63}$/

type RawWithBindings = Parameters<typeof readAdminMarketAssignmentWithoutMarketContext>[0]

export type AdminCoreDeps = {
  resolveDb?: (req: MedusaRequest) => RawWithBindings | undefined
  isEnabled?: () => boolean
}

// Włączenie dopiero po migracji grantów, zmianie panelu i obsłudze auth (DW-15-491).
// Rejestracja modułu klasy zostaje addytywna; domyślnie zachowuje dotychczasowe API.
export const ADMIN_CORE_ROLLOUT_ENV = "GP_ADMIN_CORE_MARKET_CONTEXT_ENABLED"

function requestPath(req: MedusaRequest): string {
  const r = req as MedusaRequest & { path?: string; originalUrl?: string; url?: string; baseUrl?: string }
  const raw = r.originalUrl ?? `${r.baseUrl ?? ""}${r.path ?? r.url ?? ""}`
  const q = raw.indexOf("?")
  return q >= 0 ? raw.slice(0, q) : raw
}

/** True for class `operator` entries (ADR-268), which this class does not own. */
export function isOperatorEntryPath(path: string): boolean {
  // Express domyślnie dopasowuje trasy bez rozróżniania wielkości liter
  // i dopuszcza końcowy ukośnik; klasyfikacja musi mieć te same reguły.
  path = path.toLowerCase().replace(/\/$/, "")
  return OPERATOR_ENTRY_MATCHERS.some((m) =>
    m.endsWith("/*") ? path.startsWith(m.slice(0, -1)) || path === m.slice(0, -2) : path === m
  )
}

function readHeader(req: MedusaRequest): { present: boolean; value: string | null } {
  const raw = req.headers?.[ADMIN_MARKET_HEADER]
  const v = Array.isArray(raw) ? raw[0] : raw
  if (typeof v !== "string" || !v.trim()) return { present: false, value: null }
  return { present: true, value: v.trim() }
}

function defaultResolveDb(req: MedusaRequest): RawWithBindings | undefined {
  try {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const scope = (req as any).scope
    return scope?.resolve?.(ContainerRegistrationKeys.PG_CONNECTION) as RawWithBindings | undefined
  } catch {
    return undefined
  }
}

export function createAdminCoreMarketMiddleware(deps: AdminCoreDeps = {}): Middleware {
  const resolveDb = deps.resolveDb ?? defaultResolveDb
  const isEnabled = deps.isEnabled ?? (() => process.env[ADMIN_CORE_ROLLOUT_ENV] === "1")
  return async function adminCoreMarketMiddleware(req, res, next) {
    // ADR-276 KU-79.14: dziennik wszystkich rynków wymaga super-admina,
    // niezależnie od rollout nagłówka rynku. Brak kontekstu nie otwiera trasy.
    const path = requestPath(req).toLowerCase().replace(/\/$/, "")
    if (path === "/admin/workflows-executions" || path.startsWith("/admin/workflows-executions/")) {
      const actor = (req as MedusaRequest & { auth_context?: { actor_id?: string; actor_type?: string } }).auth_context
      const db = resolveDb(req)
      if (!actor?.actor_id || actor.actor_type !== "user" || !db ||
          !await readAdminSuperAdminWithoutMarketContext(db, actor.actor_id)) {
        return res.status(403).json({ code: "ADMIN_WORKFLOW_EXECUTIONS_FORBIDDEN", message: "Super-admin access is required" })
      }
      return next()
    }
    if (!isEnabled()) return next()
    if (isOperatorEntryPath(requestPath(req))) return next()
    const actor = (req as MedusaRequest & {
      auth_context?: { actor_id?: string; actor_type?: string }
    }).auth_context
    if (!actor?.actor_id) return next()

    const header = readHeader(req)
    if (!header.present) {
      return res.status(400).json({
        code: ADMIN_CORE_ERROR_CODES.headerRequired,
        message: `${ADMIN_MARKET_HEADER} header is required on /admin/* core routes`,
      })
    }
    const marketId = header.value as string
    if (!MARKET_ID_RE.test(marketId)) {
      return res.status(400).json({
        code: ADMIN_CORE_ERROR_CODES.headerInvalid,
        message: `${ADMIN_MARKET_HEADER} header is not a market id`,
      })
    }
    const db = resolveDb(req)
    const assignment = db
      ? await readAdminMarketAssignmentWithoutMarketContext(db, actor.actor_id, marketId)
      : { is_super_admin: false, has_market_grant: false }
    if (!assignment.is_super_admin && !assignment.has_market_grant) {
      return res.status(403).json({
        code: ADMIN_CORE_ERROR_CODES.forbidden,
        message: `market ${marketId} is not assigned to the actor`,
      })
    }
    let rosterLogger: { error: (message: string, meta?: unknown) => void } = console
    try { rosterLogger = req.scope.resolve("logger") ?? console } catch { /* Logger jest opcjonalny. */ }
    try {
      const markets = await resolveSystemMarketRoster(
        req.scope,
        { surface: "workflow", name: "admin-core-market-header" },
        rosterLogger
      )
      if (!markets.includes(marketId)) {
        return res.status(403).json({ code: ADMIN_CORE_ERROR_CODES.forbidden, message: "market does not exist in instance roster" })
      }
    } catch (error) {
      rosterLogger.error("admin-core instance roster verification failed", {
        error_code: (error as { error_code?: string })?.error_code ?? "GP_ADMIN_MARKET_ROSTER_UNAVAILABLE",
      })
      return res.status(403).json({ code: ADMIN_CORE_ERROR_CODES.forbidden, message: "instance market roster could not be verified" })
    }
    const instanceId = resolveRuntimeInstanceId()
    return marketContextStorage.run(
      { market_id: marketId, ...(instanceId ? { instance_id: instanceId } : {}) },
      () => next()
    )
  }
}

/** Optional evidence from the enforcing HTTP process; never enables observation. */
export function captureAdminCoreRuntimeRegistry(req: MedusaRequest): void {
  const out = process.env.GP_RLS_HOOK_RUNTIME_REGISTRY_OUT
  if (!out) return
  const db = req.scope.resolve(ContainerRegistrationKeys.PG_CONNECTION)
  if (!isRlsPoolHookInstalled(db)) throw new Error("runtime registry requires the installed RLS hook")
  let doc: unknown
  try {
    doc = collectRuntimeSurfaceRegistry({
      router: (req as unknown as { app?: { _router?: RouterLike } }).app?._router,
      eventBus: req.scope.resolve(Modules.EVENT_BUS) as EventBusLike,
    })
  } catch (error) {
    if (!(error instanceof RuntimeRegistryProducerError)) throw error
    doc = { schema: RUNTIME_REGISTRY_SCHEMA, producer_error: { reason: error.reason, files: error.files } }
  }
  mkdirSync(dirname(out), { recursive: true })
  writeFileSync(out, JSON.stringify({ ...(doc as object), pid: process.pid, hook_installed: true }, null, 2) + "\n", "utf8")
}

/**
 * Request-local identity reader for the native core emailpass handler. Native
 * provider, password verification and JWT generation stay in Medusa. Only
 * getAuthIdentityProviderService().retrieve uses fixed SQL instead of ORM.
 * No ALS grant spans next(), no shared auth service is modified.
 */
export function authIdentityLookupMiddleware(req: MedusaRequest, _res: MedusaResponse, next: MedusaNextFunction) {
  if (authDedicatedPoolConfigured()) return next()
  captureAdminCoreRuntimeRegistry(req)
  const service = req.scope.resolve(Modules.AUTH) as unknown as {
    authenticate: (provider: string, data: unknown) => Promise<{ success?: boolean; error?: string; authIdentity?: { app_metadata?: Record<string, unknown> } }>
    getAuthIdentityProviderService: (provider: string) => Record<string, unknown>
  }
  const db = req.scope.resolve(ContainerRegistrationKeys.PG_CONNECTION) as RawWithBindings
  const scopedService = Object.create(service)
  scopedService.getAuthIdentityProviderService = (provider: string) => {
    const original = service.getAuthIdentityProviderService(provider)
    if (provider !== "emailpass") return original
    return { ...original, retrieve: async ({ entity_id }: { entity_id: string }) => {
      const identity = await readAuthIdentityWithoutMarketContext(db, entity_id, provider)
      if (!identity) throw new MedusaError(MedusaError.Types.NOT_FOUND, "Invalid email or password")
      return identity
    } }
  }

  // Prefetch after password verification: the native generator swallows graph
  // errors, so a failed role read must fail authentication before JWT creation.
  if (requestPath(req).toLowerCase().replace(/\/$/, "") === "/auth/user/emailpass") {
    scopedService.authenticate = async (provider: string, data: unknown) => {
      const result = await service.authenticate.call(scopedService, provider, data)
      const userId = result.authIdentity?.app_metadata?.user_id
      if (provider !== "emailpass" || !result.success || !FeatureFlag.isFeatureEnabled("rbac") || typeof userId !== "string" || !userId) return result
      const roles = await readAuthUserRbacRolesWithoutMarketContext(db, userId)
      if (roles === null) {
        console.error("[auth] auth_user_rbac_roles_lookup_failed")
        return { success: false, error: "Unable to resolve authentication roles" }
      }
      const query = req.scope.resolve(ContainerRegistrationKeys.QUERY) as { graph: (...args: unknown[]) => Promise<unknown> }
      const scopedQuery = Object.create(query)
      let available = true
      scopedQuery.graph = (...args: unknown[]) => {
        const q = args[0] as { entity?: string; fields?: unknown; filters?: { id?: string } } | undefined
        if (available && args.length === 1 && q && Object.keys(q).length === 3 &&
          q.entity === "user" && Array.isArray(q.fields) && q.fields.length === 1 && q.fields[0] === "rbac_roles.id" &&
          q.filters && Object.keys(q.filters).length === 1 && q.filters.id === userId) {
          available = false
          return Promise.resolve({ data: [{ rbac_roles: roles.map(id => ({ id })) }] })
        }
        return query.graph(...args)
      }
      req.scope.register({ [ContainerRegistrationKeys.QUERY]: asValue(scopedQuery) })
      return result
    }
  }
  req.scope.register({ [Modules.AUTH]: asValue(scopedService) })
  return next()
}

export function buildAdminCoreRouteMiddlewares(deps: AdminCoreDeps = {}): AdminCoreRouteMiddleware[] {
  return [
    { matcher: ADMIN_CORE_MATCHER, middlewares: [createAdminCoreMarketMiddleware(deps)] },
    { matcher: "/auth/*", middlewares: [authDedicatedRbacMiddleware] },
    { matcher: "/auth/user/emailpass", method: ["GET", "POST"], middlewares: [authIdentityLookupMiddleware] },
    { matcher: "/auth/seller/emailpass", method: ["GET", "POST"], middlewares: [authIdentityLookupMiddleware] },
  ]
}

/** Class module `admin-core` (Story 3.1 layout: composed by `composeClassRoutes`). */
export const adminCoreRoutes = {
  className: "admin-core",
  routes: buildAdminCoreRouteMiddlewares(),
} as const
