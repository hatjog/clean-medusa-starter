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
  vendorRoutes,
} from "../vendor"
import { CLASS_ROUTE_MODULES } from "../classes"

function makeReq(opts: { path?: string; method?: string; seller?: string; sessionSeller?: string } = {}) {
  const headers: Record<string, string> = opts.seller ? { "x-seller-id": opts.seller } : {}
  return {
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
  it("x-seller-id -> seller market: the rest of the chain runs inside that market context", async () => {
    resolveSellerMarketId.mockResolvedValue("bonbeauty")
    let seen: unknown = null
    await vendorMarketContextMiddleware(makeReq({ seller: "sel_a" }), makeRes() as never, (() => {
      seen = marketContextStorage.getStore()
    }) as never)
    expect(ensureRlsPoolHook).toHaveBeenCalledTimes(1)
    expect(resolveSellerMarketId).toHaveBeenCalledWith(expect.anything(), "sel_a")
    expect(seen).toEqual({ market_id: "bonbeauty", instance_id: "gp-test" })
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
  it("class module `vendor` is glued after `observation`", () => {
    expect(CLASS_ROUTE_MODULES.map((m) => m.className)).toEqual(["observation", "vendor"])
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
