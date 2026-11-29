/**
 * v1.17.0 Story 3.4 (FR-2 T0, AD-53, DW-15-474, ra-e5-5) — class `vendor`:
 * the market-context carrier of every authenticated `/vendor/*` route
 * (Mercur and GP), established BEFORE any route or upstream middleware takes a
 * connection from the pool.
 *
 * Why a separate matcher `/vendor` (and not `/vendor/*`):
 *  - the framework registers middlewares from all sources (core, plugins,
 *    project) in ONE sorted list; global matchers keep insertion order inside a
 *    branch, and the project is loaded after `@mercurjs/core`. A GP
 *    `/vendor/*` entry therefore runs AFTER Mercur's
 *    `authenticate("member") + ensureSellerMiddleware`, whose `seller_member`
 *    read is the first pool acquire of every panel request — under the RLS
 *    hook that read was denied (`missing_market_context`) and the panel
 *    answered 500 (DW-15-474, measured `/vendor/products` 500 on gp-test);
 *  - a one-segment global matcher sits in the ROOT branch of the sorter, which
 *    is emitted before its children, so `/vendor` runs before every
 *    `/vendor/*` middleware of every source (`app.use("/vendor")` covers the
 *    whole subtree).
 *
 * The seller id is taken exactly as Mercur's `ensureSellerMiddleware` takes it
 * (`x-seller-id` header, else `session.seller_id`), so the market context and
 * the membership check that Mercur performs next refer to the SAME seller. The
 * context is not an authorization: membership is still verified upstream, the
 * context only scopes the connections of the request to that seller's market.
 * The market itself comes from `seller.metadata.gp.market_id` through the
 * named one-shot hook exception (ADR-241, `resolveSellerMarketId`), never from
 * a header.
 *
 * Fail-closed:
 *  - authenticated member, seller id present, no market (or no seller) -> 409
 *    `GP_VENDOR_MARKET_CONTEXT_REQUIRED`, before any other query;
 *  - any authenticated `/vendor/*` request that reaches the GP guard
 *    (`/vendor/*`, after upstream auth) without a market context -> the same
 *    409 — the handler never runs without RLS.
 *
 * The only pass-through without a context are Mercur's unauthenticated member
 * onboarding routes (no seller exists yet) and CORS preflight; their
 * disposition is the fragment `sm-1-powierzchnie.d/vendor.json`.
 */
import type {
  MedusaNextFunction,
  MedusaRequest,
  MedusaResponse,
} from "@medusajs/framework/http"
import { authenticate } from "@medusajs/framework/http"
import { ContainerRegistrationKeys, Modules } from "@medusajs/framework/utils"
import { vendorCorsMiddleware } from "@mercurjs/core/api/utils/vendor-cors-middleware"
import type { Knex } from "knex"

import {
  HttpMarketContextError,
  resolveSellerMarketId,
  runInHttpMarketContext,
} from "../../lib/http-market-context"
import { marketContextStorage } from "../../lib/market-context"
import { runPerRosterMarket } from "../../lib/system-market-roster"
import { ensureRlsPoolHook } from "../../lib/rls-observation-mode"
import type { HookLogger } from "../../lib/rls-pool-hook"
import type { EventBusLike, RouterLike } from "../../lib/runtime-surface-registry"
import { vendorRequestPath } from "../../lib/vendor-auth-matcher"
import type { ClassRouteModule } from "./compose-class-routes"

/** Refusal code of the `vendor` class (body `code`). */
export const VENDOR_MARKET_CONTEXT_REQUIRED = "GP_VENDOR_MARKET_CONTEXT_REQUIRED"

/** Mercur's seller header (`ensureSellerMiddleware`). */
export const SELLER_ID_HEADER = "x-seller-id"

/** Carrier matcher: root-branch global, runs before every `/vendor/*` entry. */
export const VENDOR_CARRIER_MATCHER = "/vendor"
/** Guard matcher: runs after upstream auth, before any handler. */
export const VENDOR_GUARD_MATCHER = "/vendor/*"

/**
 * Mercur's unauthenticated `/vendor/*` routes (`unauthenticatedRoutes` in
 * `@mercurjs/core/.../api/vendor/middlewares.js`): member onboarding before a
 * seller exists (seller listing and selection have their own scoped paths). No seller = no market source; they pass without a context and
 * are named in the `vendor.json` fragment (DW).
 */
export const VENDOR_NO_SELLER_ROUTES: readonly RegExp[] = Object.freeze([
  /^\/vendor\/feature-flags$/,
  /^\/vendor\/stores$/,
  /^\/vendor\/members\/invites\/accept$/,
])

export function isVendorNoSellerRoute(path: string): boolean {
  return VENDOR_NO_SELLER_ROUTES.some((re) => re.test(path))
}

type VendorRequest = MedusaRequest & {
  session?: { seller_id?: unknown }
  auth_context?: { actor_id?: string; actor_type?: string }
}

/** Seller id with Mercur's precedence: header, then session. */
export function requestedSellerId(req: VendorRequest): string | null {
  const header = typeof req.get === "function" ? req.get(SELLER_ID_HEADER) : undefined
  // Selection uses the target in the body, even when the old seller is in session/header.
  const selection = vendorRequestPath(req) === "/vendor/sellers/select"
    ? (req.body as { seller_id?: unknown } | undefined)?.seller_id : undefined
  const raw = selection || header || req.session?.seller_id
  return typeof raw === "string" && raw.trim() ? raw.trim() : null
}

function resolveLogger(req: MedusaRequest): HookLogger | undefined {
  try {
    return req.scope.resolve(ContainerRegistrationKeys.LOGGER) as HookLogger
  } catch {
    return undefined
  }
}

function refuse(res: MedusaResponse, message: string): void {
  res.status(409).json({ code: VENDOR_MARKET_CONTEXT_REQUIRED, message })
}

function bypassesCarrier(req: MedusaRequest): boolean {
  const method = (req.method ?? "GET").toUpperCase()
  // Seller creation is the existing Mercur onboarding contract: allowUnregistered
  // authentication must run upstream, before a member/seller exists. This does
  // not exempt GET membership listing or POST seller selection.
  const onboarding = method === "POST" && vendorRequestPath(req) === "/vendor/sellers"
  return method === "OPTIONS" || onboarding || isVendorNoSellerRoute(vendorRequestPath(req))
}

// Member verification uses JWT signatures or the session, without DB acquire.
const authenticateMember = authenticate("member", ["session", "bearer"])
export function vendorEarlyAuthMiddleware(
  req: MedusaRequest, res: MedusaResponse, next: MedusaNextFunction
) {
  if (bypassesCarrier(req)) return next()
  return authenticateMember(req, res, next)
}

function resolveEventBus(req: MedusaRequest): EventBusLike | null {
  try { return req.scope.resolve(Modules.EVENT_BUS) as EventBusLike } catch { return null }
}

/**
 * Carrier after early CORS and member verification: resolve the seller market
 * and run upstream membership verification and the handler inside it.
 */
export async function vendorMarketContextMiddleware(
  req: MedusaRequest,
  res: MedusaResponse,
  next: MedusaNextFunction
): Promise<void> {
  if (bypassesCarrier(req)) {
    return next()
  }
  const actor = (req as VendorRequest).auth_context
  if (!actor?.actor_id || actor.actor_type !== "member") return next()
  const sellerId = requestedSellerId(req as VendorRequest)
  const listing = vendorRequestPath(req) === "/vendor/sellers" && req.method === "GET"
  if (listing) return listMemberSellers(req, res)
  if (!sellerId) {
    // Upstream refuses without a seller (401 without credentials, 400
    // `x-seller-id header is required`) before any query; should anything get
    // further, the guard below refuses with the class code.
    return next()
  }
  const db = req.scope.resolve(ContainerRegistrationKeys.PG_CONNECTION) as Knex
  await ensureRlsPoolHook(db as never, resolveLogger(req), process.env, {
    router: (req as unknown as { app?: { _router?: RouterLike } }).app?._router ?? null,
    eventBus: resolveEventBus(req),
  })
  let marketId: string
  try {
    marketId = await resolveSellerMarketId(db, sellerId)
  } catch (error) {
    if (error instanceof HttpMarketContextError) {
      return refuse(res, "seller has no declared market; /vendor/* refuses to run without RLS")
    }
    throw error
  }
  try {
    await runInHttpMarketContext(marketId, async () => {
      next()
    })
  } catch (error) {
    if (error instanceof HttpMarketContextError) {
      return refuse(res, error.message)
    }
    throw error
  }
}

/** Authenticated bootstrap: enumerate an explicit instance roster, query inside each
 * market, retain only that market's memberships and paginate AFTER aggregation.
 * seller is not RLS-protected on every deployment, hence the explicit metadata
 * filter is required as well as the carrier. No member-selected market is guessed.
 */
async function listMemberSellers(req: MedusaRequest, res: MedusaResponse): Promise<void> {
  const offset = req.query?.offset === undefined ? 0 : Number(req.query.offset)
  const limit = req.query?.limit === undefined ? 50 : Number(req.query.limit)
  if (!Number.isSafeInteger(offset) || offset < 0 || !Number.isSafeInteger(limit) || limit < 1 || limit > 1000) {
    res.status(400).json({ message: "offset and limit must be valid pagination integers (limit 1..1000)" })
    return
  }
  const db = req.scope.resolve(ContainerRegistrationKeys.PG_CONNECTION) as Knex
  const logger = resolveLogger(req)
  await ensureRlsPoolHook(db as never, logger, process.env, {
    router: (req as unknown as { app?: { _router?: RouterLike } }).app?._router ?? null,
    eventBus: resolveEventBus(req),
  })
  const query = req.scope.resolve(ContainerRegistrationKeys.QUERY)
  const read = async (marketId: string) => {
    const { data } = await query.graph({
      entity: "seller_member",
      fields: ["*", "seller.*"],
      filters: { member_id: (req as VendorRequest).auth_context!.actor_id },
    })
    // Relation status operators are not supported by the typed graph API.
    // Filter before aggregation/count/pagination, preserving other statuses.
    return data.filter((row) => row.seller?.status !== "terminated"
      && (row.seller?.metadata as { gp?: { market_id?: unknown } } | null | undefined)?.gp?.market_id === marketId)
  }
  const groups: any[][] = []
  try {
    const outcomes = await runPerRosterMarket(req.scope, { surface: "workflow", name: "vendor-member-bootstrap" },
      { error: (m, meta) => logger?.error?.(m, meta) }, read)
    for (const outcome of outcomes) {
      // Story 3.5 isolates failures and still attempts every roster market.
      // An incomplete membership list must never look like a complete login.
      if (outcome.status === "failed") {
        return refuse(res, "member bootstrap could not read every configured market")
      }
      groups.push(outcome.value)
    }
  } catch (error) {
    if (error instanceof HttpMarketContextError || ["GP_SYSTEM_MARKET_ROSTER_EMPTY", "GP_SYSTEM_MARKET_CONTEXT_DENIED"].includes((error as { error_code?: string }).error_code ?? "")) {
      return refuse(res, "member bootstrap requires configured markets and declared seller markets")
    }
    throw error
  }
  const rows = [...new Map(groups.flat().map((row: any) => [row.id, row])).values()]
    .sort((a: any, b: any) => String(a.id).localeCompare(String(b.id)))
  res.json({ seller_members: rows.slice(offset, offset + limit), count: rows.length, offset, limit })
}

/**
 * Guard: no authenticated `/vendor/*` handler runs without a market context.
 */
export function vendorMarketGuardMiddleware(
  req: MedusaRequest,
  res: MedusaResponse,
  next: MedusaNextFunction
): void {
  if (marketContextStorage.getStore()?.market_id || bypassesCarrier(req)) {
    return next()
  }
  return refuse(res, "/vendor/* request without market context")
}

export const vendorRoutes: ClassRouteModule = {
  className: "vendor",
  routes: [
    { matcher: VENDOR_CARRIER_MATCHER, middlewares: [vendorCorsMiddleware, vendorEarlyAuthMiddleware, vendorMarketContextMiddleware] },
    { matcher: VENDOR_GUARD_MATCHER, middlewares: [vendorMarketGuardMiddleware] },
  ],
}
