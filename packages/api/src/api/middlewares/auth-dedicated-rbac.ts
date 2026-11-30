import { ContainerRegistrationKeys, FeatureFlag, MedusaError, Modules } from "@medusajs/framework/utils"
import { asValue } from "awilix"
import { MedusaNextFunction, MedusaRequest, MedusaResponse } from "@medusajs/framework/http"
import { readAuthUserRbacRolesWithoutMarketContext } from "../../lib/rls-pool-hook"

export function authDedicatedPoolConfigured(): boolean {
  return !!process.env.GP_AUTH_IDENTITY_DATABASE_URL?.trim()
}

/**
 * ADR-276 P1: natywne operacje auth pozostają na puli modułu. Jedyny adapter
 * dotyczy odczytu ról JWT user przez nazwany wyjątek na puli z hookiem.
 * Prefetch przed generatorem, który połyka błędy query.graph, odmawia JWT.
 */
export function authDedicatedRbacMiddleware(req: MedusaRequest, res: MedusaResponse, next: MedusaNextFunction) {
  if (!authDedicatedPoolConfigured()) return next()
  let path: string
  try {
    path = decodeURIComponent(((req as any).originalUrl || req.url || "").split("?")[0]).replace(/\/$/, "").toLowerCase()
  } catch {
    return res.status(400).json({ code: "AUTH_ROUTE_PATH_INVALID", message: "Invalid auth route encoding" })
  }
  const refresh = path === "/auth/token/refresh"
  const userRoute = /^\/auth\/user\/[^/]+(?:\/(?:register|callback))?$/.test(path)
  if (!userRoute && !refresh) return next()
  const service = req.scope.resolve(Modules.AUTH) as any
  const scoped = Object.create(service)

  const rolesForIdentity = async (identity: any) => {
    if (!FeatureFlag.isFeatureEnabled("rbac")) return
    const userId = identity?.app_metadata?.user_id
    if (typeof userId !== "string" || !userId) return
    const db = req.scope.resolve(ContainerRegistrationKeys.PG_CONNECTION) as Parameters<typeof readAuthUserRbacRolesWithoutMarketContext>[0]
    const roles = await readAuthUserRbacRolesWithoutMarketContext(db, userId)
    if (roles === null) throw new MedusaError(MedusaError.Types.UNAUTHORIZED, "Unable to resolve authentication roles")
    const query = req.scope.resolve(ContainerRegistrationKeys.QUERY) as { graph: (...args: unknown[]) => Promise<unknown> }
    const adapter = Object.create(query)
    let available = true
    adapter.graph = (...args: unknown[]) => {
      const q = args[0] as { entity?: string; fields?: unknown; filters?: { id?: string } } | undefined
      if (available && args.length === 1 && q && Object.keys(q).length === 3 && q.entity === "user" &&
          Array.isArray(q.fields) && q.fields.length === 1 && q.fields[0] === "rbac_roles.id" &&
          q.filters && Object.keys(q.filters).length === 1 && q.filters.id === userId) {
        available = false
        return Promise.resolve({ data: [{ rbac_roles: roles.map(id => ({ id })) }] })
      }
      return query.graph(...args)
    }
    req.scope.register({ [ContainerRegistrationKeys.QUERY]: asValue(adapter) })
  }
  // Native handlers: emailpass GET/POST, register POST, callback GET/POST.
  for (const method of ["authenticate", "register", "validateCallback"]) {
    if (typeof service[method] !== "function") continue
    scoped[method] = async (...args: unknown[]) => {
      const result = await service[method](...args)
      if (result?.success && result.authIdentity) await rolesForIdentity(result.authIdentity)
      return result
    }
  }
  if (refresh) {
    scoped.retrieveAuthIdentity = async (...args: unknown[]) => {
      const identity = await service.retrieveAuthIdentity(...args)
      // authenticate ustawia auth_context PO globalnym middleware /auth/*.
      if ((req as MedusaRequest & { auth_context?: { actor_type?: string } }).auth_context?.actor_type === "user") await rolesForIdentity(identity)
      return identity
    }
  }
  req.scope.register({ [Modules.AUTH]: asValue(scoped) })
  return next()
}
