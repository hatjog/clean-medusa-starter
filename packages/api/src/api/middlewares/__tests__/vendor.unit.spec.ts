/**
 * v1.17.0 Story 3.4 (AC1) — class `vendor`: market-context carrier before
 * acquire + fail-closed guard. Pool and hook are stubbed here; the real-PG
 * proof is `__tests__/integration/story-3-4-vendor-market-context-pg.integration.test.ts`.
 */
import { dirname, join } from "node:path"

const resolveSellerMarketId = jest.fn()
const ensureRlsPoolHook = jest.fn(async () => undefined)

jest.mock("../../../lib/http-market-context", () => {
  const actual = jest.requireActual("../../../lib/http-market-context")
  return { ...actual, resolveSellerMarketId: (...a: unknown[]) => resolveSellerMarketId(...a) }
})
jest.mock("../../../lib/rls-observation-mode", () => ({
  ensureRlsPoolHook: (...a: unknown[]) => ensureRlsPoolHook(...(a as [])),
}))

import { HttpMarketContextError } from "../../../lib/http-market-context"
import { marketContextStorage } from "../../../lib/market-context"
import {
  VENDOR_CARRIER_MATCHER,
  VENDOR_GUARD_MATCHER,
  VENDOR_MARKET_CONTEXT_REQUIRED,
  requestedSellerId,
  vendorMarketContextMiddleware,
  vendorMarketGuardMiddleware,
  vendorEarlyAuthMiddleware,
  vendorRoutes,
} from "../vendor"
import { CLASS_ROUTE_MODULES } from "../classes"

function makeReq(opts: { path?: string; method?: string; seller?: string; sessionSeller?: string; anonymous?: boolean } = {}) {
  const headers: Record<string, string> = opts.seller ? { "x-seller-id": opts.seller } : {}
  return {
    auth_context: opts.anonymous ? undefined : { actor_id: "mem_a", actor_type: "member" },
    app: { _router: { stack: [] } },
    method: opts.method ?? "GET",
    originalUrl: opts.path ?? "/vendor/products",
    get: (h: string) => headers[h.toLowerCase()],
    session: opts.sessionSeller ? { seller_id: opts.sessionSeller } : undefined,
    scope: { resolve: (k: string) => (k === "logger" ? { info() {}, error() {} } : { client: {} }) },
  } as never
}
function makeRes() {
  const res = { statusCode: 200, body: undefined as unknown, status(c: number) { res.statusCode = c; return res }, json(b: unknown) { res.body = b; return res } }
  return res
}

const ORIGINAL_INSTANCE = process.env.GP_INSTANCE_ID
beforeEach(() => {
  resolveSellerMarketId.mockReset()
  ensureRlsPoolHook.mockClear()
  process.env.GP_INSTANCE_ID = "gp-test"
})
afterAll(() => {
  process.env.GP_INSTANCE_ID = ORIGINAL_INSTANCE
})

describe("Story 3.4 AC1 — vendorMarketContextMiddleware", () => {
  it.each(["bonbeauty", "testmarketb"])("x-seller-id -> seller market %s: the rest of the chain runs inside that market context", async (market) => {
    resolveSellerMarketId.mockResolvedValue(market)
    let seen: unknown = null
    await vendorMarketContextMiddleware(makeReq({ seller: "sel_a" }), makeRes() as never, (() => {
      seen = marketContextStorage.getStore()
    }) as never)
    expect(ensureRlsPoolHook).toHaveBeenCalledTimes(1)
    expect(resolveSellerMarketId).toHaveBeenCalledWith(expect.anything(), "sel_a")
    expect(seen).toEqual({ market_id: market, instance_id: "gp-test" })
    expect(ensureRlsPoolHook).toHaveBeenCalledWith(expect.anything(), expect.anything(), process.env, {
      router: { stack: [] }, eventBus: expect.anything(),
    })
  })

  it("anonymous seller header never resolves seller or starts the hook", async () => {
    const next = jest.fn()
    await vendorMarketContextMiddleware(makeReq({ seller: "sel_unknown", anonymous: true }), makeRes() as never, next as never)
    expect(resolveSellerMarketId).not.toHaveBeenCalled()
    expect(ensureRlsPoolHook).not.toHaveBeenCalled()
    expect(next).toHaveBeenCalledTimes(1)
  })

  it("seller id taken with Mercur's precedence: header, then session", () => {
    expect(requestedSellerId(makeReq({ seller: "sel_h", sessionSeller: "sel_s" }))).toBe("sel_h")
    expect(requestedSellerId(makeReq({ sessionSeller: "sel_s" }))).toBe("sel_s")
    expect(requestedSellerId(makeReq())).toBeNull()
  })

  it("seller without market -> 409 with class code, chain NOT continued", async () => {
    resolveSellerMarketId.mockRejectedValue(new HttpMarketContextError("no market"))
    const res = makeRes()
    const next = jest.fn()
    await vendorMarketContextMiddleware(makeReq({ seller: "sel_x" }), res as never, next as never)
    expect(next).not.toHaveBeenCalled()
    expect(res.statusCode).toBe(409)
    expect(res.body).toMatchObject({ code: VENDOR_MARKET_CONTEXT_REQUIRED })
  })

  it("invalid instance id -> 409, chain NOT continued", async () => {
    process.env.GP_INSTANCE_ID = ""
    resolveSellerMarketId.mockResolvedValue("bonbeauty")
    const res = makeRes()
    const next = jest.fn()
    await vendorMarketContextMiddleware(makeReq({ seller: "sel_a" }), res as never, next as never)
    expect(next).not.toHaveBeenCalled()
    expect(res.statusCode).toBe(409)
  })

  it("no seller id: pass-through without lookup (upstream refuses before any query)", async () => {
    const next = jest.fn()
    await vendorMarketContextMiddleware(makeReq(), makeRes() as never, next as never)
    expect(next).toHaveBeenCalledTimes(1)
    expect(resolveSellerMarketId).not.toHaveBeenCalled()
  })

  it.each(["/vendor/sellers", "/vendor/sellers/select", "/vendor/feature-flags", "/vendor/stores", "/vendor/members/invites/accept"])(
    "Mercur no-seller route %s and OPTIONS bypass the carrier",
    async (path) => {
      const next = jest.fn()
      await vendorMarketContextMiddleware(makeReq({ path, seller: "sel_a" }), makeRes() as never, next as never)
      await vendorMarketContextMiddleware(makeReq({ method: "OPTIONS", seller: "sel_a" }), makeRes() as never, next as never)
      expect(next).toHaveBeenCalledTimes(2)
      expect(resolveSellerMarketId).not.toHaveBeenCalled()
    }
  )
})

describe("Story 3.4 AC1 — vendorMarketGuardMiddleware (fail-closed)", () => {
  it("authenticated /vendor/* without context -> 409, handler never reached", () => {
    const res = makeRes()
    const next = jest.fn()
    vendorMarketGuardMiddleware(makeReq({ seller: "sel_a" }), res as never, next as never)
    expect(next).not.toHaveBeenCalled()
    expect(res.statusCode).toBe(409)
    expect(res.body).toMatchObject({ code: VENDOR_MARKET_CONTEXT_REQUIRED })
  })

  it("inside a market context -> next", () => {
    const next = jest.fn()
    marketContextStorage.run({ market_id: "bonbeauty", instance_id: "gp-test" }, () =>
      vendorMarketGuardMiddleware(makeReq(), makeRes() as never, next as never)
    )
    expect(next).toHaveBeenCalledTimes(1)
  })
})

describe("Story 3.4 AC1 — registration order", () => {
  it("CORS precedes member verification; anonymous invalid credentials never query seller", async () => {
    const req = makeReq({ seller: "sel_unknown", anonymous: true }) as any
    req.headers = { origin: "http://panel.test", authorization: "Bearer invalid" }
    req.scope.resolve = () => ({ projectConfig: { http: { vendorCors: "http://panel.test", jwtSecret: "unit-test-only" } } })
    const headers: Record<string, unknown> = {}
    const res = Object.assign(makeRes(), {
      setHeader: (k: string, v: unknown) => { headers[k.toLowerCase()] = v },
      getHeader: (k: string) => headers[k.toLowerCase()],
    })
    const cors = vendorRoutes.routes[0].middlewares![0] as Function
    await new Promise<void>((resolve) => cors(req, res, resolve))
    const next = jest.fn()
    await vendorEarlyAuthMiddleware(req, res as never, next as never)
    expect(res.statusCode).toBe(401)
    expect(next).not.toHaveBeenCalled()
    expect(resolveSellerMarketId).not.toHaveBeenCalled()
    expect(headers["access-control-allow-origin"]).toBe("http://panel.test")
  })

  it("member session with missing market receives a readable CORS 409", async () => {
    const req = makeReq({ seller: "sel_none" }) as any
    req.headers = { origin: "http://panel.test" }
    req.session = { auth_context: { actor_id: "mem_a", actor_type: "member" } }
    req.scope.resolve = (k: string) => k === "configModule"
      ? { projectConfig: { http: { vendorCors: "http://panel.test" } } } : { client: {} }
    const headers: Record<string, unknown> = {}
    const res = Object.assign(makeRes(), {
      setHeader: (k: string, v: unknown) => { headers[k.toLowerCase()] = v },
      getHeader: (k: string) => headers[k.toLowerCase()],
    })
    const cors = vendorRoutes.routes[0].middlewares![0] as Function
    await new Promise<void>((resolve) => cors(req, res, resolve))
    const authed = jest.fn()
    await vendorEarlyAuthMiddleware(req, res as never, authed as never)
    expect(authed).toHaveBeenCalledTimes(1)
    resolveSellerMarketId.mockRejectedValue(new HttpMarketContextError("missing market"))
    await vendorMarketContextMiddleware(req, res as never, jest.fn())
    expect(res.statusCode).toBe(409)
    expect(headers["access-control-allow-origin"]).toBe("http://panel.test")
    expect(res.body).toMatchObject({ code: VENDOR_MARKET_CONTEXT_REQUIRED })
  })

  it.each(["bonbeauty", "testmarketb"])("AC4 real carrier acquires with %s; removing it denies acquire in isolation", async (market) => {
    const { installRlsPoolHook, RlsMarketContextRequiredError } = jest.requireActual("../../../lib/rls-pool-hook")
    const connection = { query: jest.fn().mockResolvedValue(undefined), end: jest.fn() }
    const client = {
      acquireConnection: jest.fn().mockResolvedValue(connection),
      releaseConnection: jest.fn(), destroyRawConnection: jest.fn(),
    }
    const errors = jest.fn()
    installRlsPoolHook({ client }, { error: errors })
    resolveSellerMarketId.mockResolvedValue(market)
    // Calls the product carrier. A source mutant returning next() fails this acquire.
    await new Promise<void>((resolve, reject) => {
      void vendorMarketContextMiddleware(makeReq({ seller: "sel_scoped" }), makeRes() as never, (() => {
        client.acquireConnection().then(() => resolve(), reject)
      }) as never).catch(reject)
    })
    expect(connection.query).toHaveBeenCalledWith("SELECT set_config('app.gp_market_id', $1, false)", [market])
    expect(errors).not.toHaveBeenCalled()
    await expect(client.acquireConnection()).rejects.toBeInstanceOf(RlsMarketContextRequiredError)
    expect(errors).toHaveBeenCalledTimes(1)
  })

  it("class module `vendor` is glued after `observation`", () => {
    expect(CLASS_ROUTE_MODULES.map((m) => m.className)).toEqual(expect.arrayContaining(["observation", "vendor"]))
    expect(vendorRoutes.routes.map((r) => r.matcher)).toEqual([VENDOR_CARRIER_MATCHER, VENDOR_GUARD_MATCHER])
  })

  it("framework RoutesSorter: the carrier precedes Mercur's earlier-registered /vendor/* (ensureSeller) middleware", () => {
    const httpDir = dirname(require.resolve("@medusajs/framework/http"))
    const { RoutesSorter } = jest.requireActual(join(httpDir, "routes-sorter.js")) as {
      RoutesSorter: new (r: unknown[]) => { sort(): Array<{ matcher: string; handler: unknown }> }
    }
    const mercurEnsureSeller = () => undefined
    const flat = [
      { matcher: "/vendor/*", handler: mercurEnsureSeller },
      ...vendorRoutes.routes.flatMap((r) => (r.middlewares ?? []).map((handler) => ({ matcher: r.matcher, handler }))),
    ]
    const order = new RoutesSorter(flat).sort().map((r) => r.handler)
    expect(order.indexOf(vendorMarketContextMiddleware)).toBeLessThan(order.indexOf(mercurEnsureSeller))
    expect(order.indexOf(mercurEnsureSeller)).toBeLessThan(order.indexOf(vendorMarketGuardMiddleware))
  })
})
