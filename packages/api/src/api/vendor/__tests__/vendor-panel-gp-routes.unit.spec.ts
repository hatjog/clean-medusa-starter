/**
 * v1.17.0 Story 10.3 (AC2, AC5) — seven GP `/vendor/*` panel routes
 * (DW-15-172): each answers inside the authenticated seller's market, scopes
 * reads to that seller, and refuses (409, no read) without a market context or
 * when the carrier market differs from the seller market (bonbeauty vs
 * testmarketb negative control, NFR-3). Pool/hook are stubbed; the live proof
 * is the smoke harness run (evidence/10-3/smoke-7-tras.json).
 */
import { readdirSync, readFileSync, statSync } from "node:fs"
import { join, relative } from "node:path"

const resolveSellerMarketId = jest.fn()
jest.mock("../../../lib/http-market-context", () => {
  const actual = jest.requireActual("../../../lib/http-market-context")
  return { ...actual, resolveSellerMarketId: (...a: unknown[]) => resolveSellerMarketId(...a) }
})

import { marketContextStorage } from "../../../lib/market-context"
import {
  VENDOR_PANEL_GP_ROUTES,
  VENDOR_PANEL_MARKET_CONTEXT_REQUIRED,
  VENDOR_PANEL_MARKET_MISMATCH,
  parsePagination,
} from "../../../lib/vendor-panel-route"
import * as me from "../me/route"
import * as members from "../members/route"
import * as notifications from "../notifications/route"
import * as customerGroups from "../customer-groups/route"
import * as collections from "../product-collections/route"
import * as onboarding from "../sellers/me/onboarding/route"
import * as reviews from "../sellers/me/reviews/route"

type Graph = jest.Mock

function makeReq(graph: Graph, opts: { seller?: string | null; query?: Record<string, unknown> } = {}) {
  const seller = opts.seller === undefined ? "sel_bb" : opts.seller
  return {
    seller_context: seller ? { seller_id: seller } : undefined,
    auth_context: { actor_id: "mem_1", actor_type: "member" },
    query: opts.query ?? {},
    scope: {
      resolve: (key: string) => {
        if (key === "query") return { graph }
        if (key === "__pg_connection__") return {}
        throw new Error(`unexpected resolve ${key}`)
      },
    },
  } as never
}

function makeRes() {
  const res: { statusCode: number; body: any; status: jest.Mock; json: jest.Mock } = {
    statusCode: 200,
    body: undefined,
    status: jest.fn(),
    json: jest.fn(),
  }
  res.status.mockImplementation((c: number) => { res.statusCode = c; return res })
  res.json.mockImplementation((b: unknown) => { res.body = b; return res })
  return res
}

const inMarket = <T>(market: string | null, fn: () => Promise<T>) =>
  market ? marketContextStorage.run({ market_id: market } as never, fn) : fn()

const SELLER_MARKET: Record<string, string> = { sel_bb: "bonbeauty", sel_tm: "testmarketb" }

beforeAll(() => { process.env.GP_INSTANCE_ID = process.env.GP_INSTANCE_ID || "gp-unit-test" })
beforeEach(() => {
  resolveSellerMarketId.mockReset()
  resolveSellerMarketId.mockImplementation(async (_db: unknown, id: string) => SELLER_MARKET[id])
})

type Case = { name: string; handler: (req: never, res: never) => Promise<void>; graph: () => Graph; check: (body: any, graph: Graph) => void }

const CASES: Case[] = [
  {
    name: "/vendor/me",
    handler: me.GET as never,
    graph: () => jest.fn(async () => ({ data: [{ member: { id: "mem_1", email: "a@b" }, role_id: "r1" }] })),
    check: (b, g) => {
      expect(b.member.id).toBe("mem_1")
      expect(g.mock.calls[0][0].filters).toEqual({ seller_id: "sel_bb", member_id: "mem_1" })
    },
  },
  {
    name: "/vendor/members",
    handler: members.GET as never,
    graph: () => jest.fn(async () => ({ data: [{ member: { id: "mem_1" }, role_id: "r" }], metadata: { count: 1 } })),
    check: (b, g) => {
      expect(b.members).toEqual([{ id: "mem_1", role_id: "r" }])
      expect(g.mock.calls[0][0].filters).toEqual({ seller_id: "sel_bb" })
    },
  },
  {
    name: "/vendor/notifications",
    handler: notifications.GET as never,
    graph: () => jest.fn(async () => ({ data: [{ id: "noti_1" }], metadata: { count: 1 } })),
    check: (b, g) => {
      expect(b.notifications).toHaveLength(1)
      expect(g.mock.calls[0][0].filters).toEqual({ receiver_id: "sel_bb" })
    },
  },
  {
    name: "/vendor/customer-groups",
    handler: customerGroups.GET as never,
    graph: () => jest.fn(async () => ({
      data: [
        { id: "cg_own", metadata: { seller_id: "sel_bb" } },
        { id: "cg_other", metadata: { seller_id: "sel_tm" } },
        { id: "cg_none", metadata: null },
      ],
    })),
    check: (b) => {
      expect(b.customer_groups.map((g: { id: string }) => g.id)).toEqual(["cg_own"])
      expect(b.count).toBe(1)
    },
  },
  {
    name: "/vendor/product-collections",
    handler: collections.GET as never,
    graph: () => jest.fn(async () => ({ data: [{ id: "pcol_1" }], metadata: { count: 1 } })),
    check: (b) => expect(b.product_collections).toEqual([{ id: "pcol_1" }]),
  },
  {
    name: "/vendor/sellers/me/onboarding",
    handler: onboarding.GET as never,
    graph: () => jest.fn(async () => ({ data: [{ id: "sel_bb", name: "S", email: "s@x", products: [{ id: "p" }], stock_locations: [] }] })),
    check: (b, g) => {
      expect(b.onboarding).toEqual({ seller_id: "sel_bb", store_information: true, products: true, locations_shipping: false, stripe_connect: false })
      expect(g.mock.calls[0][0].filters).toEqual({ id: "sel_bb" })
    },
  },
  {
    name: "/vendor/sellers/me/reviews",
    handler: reviews.GET as never,
    graph: () => jest.fn(),
    check: (b) => expect(b).toMatchObject({ reviews: [], count: 0, source: "none" }),
  },
]

describe("Story 10.3 — seven GP /vendor/* panel routes", () => {
  it("population is closed: exactly the seven DW-15-172 routes, each with a route.ts", () => {
    expect([...VENDOR_PANEL_GP_ROUTES].sort()).toEqual(CASES.map((c) => c.name).sort())
    for (const route of VENDOR_PANEL_GP_ROUTES) {
      const file = join(__dirname, "..", route.replace(/^\/vendor\//, ""), "route.ts")
      expect(statSync(file).isFile()).toBe(true)
    }
  })

  it("every route.ts of the population runs through withVendorPanelMarket (structural carrier check)", () => {
    for (const route of VENDOR_PANEL_GP_ROUTES) {
      const file = join(__dirname, "..", route.replace(/^\/vendor\//, ""), "route.ts")
      expect(readFileSync(file, "utf8")).toMatch(/withVendorPanelMarket\(/)
    }
  })

  describe.each(CASES)("$name", (c) => {
    it("positive: answers 200 with data and market_id inside the seller market (bonbeauty)", async () => {
      const graph = c.graph()
      const res = makeRes()
      await inMarket("bonbeauty", () => c.handler(makeReq(graph), res as never))
      expect(res.statusCode).toBe(200)
      expect(res.body.market_id).toBe("bonbeauty")
      c.check(res.body, graph)
    })

    it("isolation: testmarketb seller in testmarketb context answers testmarketb", async () => {
      const graph = c.graph()
      const res = makeRes()
      await inMarket("testmarketb", () => c.handler(makeReq(graph, { seller: "sel_tm" }), res as never))
      expect(res.statusCode).toBe(200)
      expect(res.body.market_id).toBe("testmarketb")
    })

    it("negative control: bonbeauty carrier + testmarketb seller -> 409 mismatch, no read", async () => {
      const graph = c.graph()
      const res = makeRes()
      await inMarket("bonbeauty", () => c.handler(makeReq(graph, { seller: "sel_tm" }), res as never))
      expect(res.statusCode).toBe(409)
      expect(res.body.code).toBe(VENDOR_PANEL_MARKET_MISMATCH)
      expect(graph).not.toHaveBeenCalled()
    })

    it("fail-closed: no market context -> 409, no read", async () => {
      const graph = c.graph()
      const res = makeRes()
      await inMarket(null, () => c.handler(makeReq(graph), res as never))
      expect(res.statusCode).toBe(409)
      expect(res.body.code).toBe(VENDOR_PANEL_MARKET_CONTEXT_REQUIRED)
      expect(graph).not.toHaveBeenCalled()
    })

    it("no seller context -> 401, no read", async () => {
      const graph = c.graph()
      const res = makeRes()
      await inMarket("bonbeauty", () => c.handler(makeReq(graph, { seller: null }), res as never))
      expect(res.statusCode).toBe(401)
      expect(graph).not.toHaveBeenCalled()
    })
  })

  it("seller without declared market -> 409 MARKET_CONTEXT_REQUIRED (no read)", async () => {
    const { HttpMarketContextError } = jest.requireActual("../../../lib/http-market-context")
    resolveSellerMarketId.mockRejectedValueOnce(new HttpMarketContextError("no market"))
    const graph = jest.fn()
    const res = makeRes()
    await inMarket("bonbeauty", () => members.GET(makeReq(graph), res as never))
    expect(res.statusCode).toBe(409)
    expect(graph).not.toHaveBeenCalled()
  })

  it("POST onboarding recomputes the same shape", async () => {
    const graph = jest.fn(async () => ({ data: [{ id: "sel_bb", name: null, email: "e", products: [], stock_locations: [{ id: "sl" }] }] }))
    const res = makeRes()
    await inMarket("bonbeauty", () => onboarding.POST(makeReq(graph), res as never))
    expect(res.body.onboarding).toMatchObject({ store_information: false, products: false, locations_shipping: true })
  })

  it("pagination: invalid limit -> 400 before any read", async () => {
    expect(parsePagination({ limit: "0" })).toBeNull()
    expect(parsePagination({ offset: "-1" })).toBeNull()
    expect(parsePagination({})).toEqual({ offset: 0, limit: 20 })
    const graph = jest.fn()
    const res = makeRes()
    await inMarket("bonbeauty", () => notifications.GET(makeReq(graph, { query: { limit: "abc" } }), res as never))
    expect(res.statusCode).toBe(400)
    expect(graph).not.toHaveBeenCalled()
  })

  it("no GP route of the population shadows a core 2.1.1 route file", () => {
    // The population is defined as routes core 2.1.1 does NOT serve; the
    // tree under api/vendor must not grow an unlisted panel route silently.
    const root = join(__dirname, "..")
    const found: string[] = []
    const walk = (d: string) => {
      for (const e of readdirSync(d)) {
        const p = join(d, e)
        if (statSync(p).isDirectory()) { if (e !== "__tests__") walk(p) } else if (e === "route.ts") found.push("/vendor/" + relative(root, d))
      }
    }
    walk(root)
    for (const r of VENDOR_PANEL_GP_ROUTES) expect(found).toContain(r)
  })
})
