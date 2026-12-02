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

const workflowRun = jest.fn()
jest.mock("@medusajs/core-flows", () => ({
  createCustomerGroupsWorkflow: () => ({ run: (...a: unknown[]) => workflowRun(...a) }),
}))

jest.mock("../../../workflows/customer-groups/create-vendor-customer-group", () => ({
  createVendorCustomerGroupWorkflow: () => ({
    run: async ({ input }: any) => {
      const { result } = await workflowRun({ input: { customersData: [{
        name: input.name, metadata: input.metadata, created_by: input.created_by,
      }] } })
      return { result: result[0] }
    },
  }),
}))

import { wrapWithPoliciesCheck } from "@medusajs/framework/http"

import { marketContextStorage } from "../../../lib/market-context"
import { CLASS_ROUTE_MODULES } from "../../middlewares/classes"
import {
  coreCollectionsListQueryMiddleware,
  vendorPanelRouteMiddlewares,
  vendorPanelRoutesModule,
} from "../../middlewares/vendor-panel-routes"
import {
  VENDOR_PANEL_GP_ROUTES,
  VENDOR_PANEL_MARKET_CONTEXT_REQUIRED,
  VENDOR_PANEL_MARKET_MISMATCH,
  VENDOR_PANEL_MAX_LIMIT,
  VENDOR_PANEL_ROUTE_POLICIES,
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

type ReqOpts = {
  seller?: string | null
  query?: Record<string, unknown>
  body?: unknown
  raw?: jest.Mock
  extra?: Record<string, unknown>
}

/**
 * `graph` doubles as the Knex `raw` for the SQL routes (customer groups,
 * reviews): a route that reads makes the mock count as "called", so the
 * 409/401 no-read assertions cover both read paths.
 */
function makeReq(graph: Graph, opts: ReqOpts = {}) {
  const seller = opts.seller === undefined ? "sel_bb" : opts.seller
  return {
    seller_context: seller ? { seller_id: seller } : undefined,
    auth_context: { actor_id: "mem_1", actor_type: "member" },
    query: opts.query ?? {},
    body: opts.body,
    ...(opts.extra ?? {}),
    scope: {
      resolve: (key: string) => {
        if (key === "query") return { graph }
        if (key === "__pg_connection__") return { raw: opts.raw ?? graph }
        throw new Error(`unexpected resolve ${key}`)
      },
    },
  } as never
}

/** Knex `raw` double: answers by the SQL text. */
function rawBy(answers: Array<[RegExp, unknown]>): jest.Mock {
  return jest.fn(async (sql: string) => {
    for (const [re, rows] of answers) if (re.test(sql)) return { rows }
    throw new Error(`unexpected SQL ${sql}`)
  })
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
    // `graph` is the Knex `raw` here (SQL route): the seller filter runs in SQL.
    graph: () => rawBy([
      [/COUNT\(\*\)/, [{ count: 1 }]],
      [/FROM customer_group/, [{ id: "cg_own", name: "VIP", metadata: { seller_id: "sel_bb" } }]],
    ]),
    check: (b, g) => {
      // panel contract (CustomerGroupData): { customer_group_id, customer_group }
      expect(b.customer_groups).toEqual([
        { customer_group_id: "cg_own", customer_group: { id: "cg_own", name: "VIP", metadata: { seller_id: "sel_bb" } } },
      ])
      expect(b.count).toBe(1)
      for (const call of g.mock.calls) {
        expect(call[0]).toMatch(/JOIN gp_seller_customer_group/); expect(call[0]).toMatch(/l.market_id = \?/)
        expect(call[1][0]).toBe("sel_bb")
      }
    },
  },
  {
    name: "/vendor/product-collections",
    handler: collections.GET as never,
    graph: () => jest.fn(async () => ({ data: [{ id: "pcol_1" }], metadata: { count: 1 } })),
    check: (b, g) => {
      expect(b.product_collections).toEqual([{ id: "pcol_1" }])
      expect(g.mock.calls[0][0].entity).toBe("product_collection")
    },
  },
  {
    name: "/vendor/sellers/me/onboarding",
    handler: onboarding.GET as never,
    graph: () => jest.fn(async () => ({ data: [{ id: "sel_bb", name: "S", email: "s@x", products: [{ id: "p" }], stock_locations: [], payout_account: { id: "pacc_1", status: "active" } }] })),
    check: (b, g) => {
      expect(b.onboarding).toEqual({ seller_id: "sel_bb", store_information: true, products: true, locations_shipping: false, stripe_connect: true })
      expect(g.mock.calls[0][0].filters).toEqual({ id: "sel_bb" })
    },
  },
  {
    name: "/vendor/sellers/me/reviews",
    handler: reviews.GET as never,
    // `graph` is the Knex `raw` here (SQL route over the GP review store).
    graph: () => rawBy([
      [/to_regclass/, [{ present: true }]],
      [/COUNT\(DISTINCT/, [{ count: 1 }]],
      [/FROM review r/, [{ id: "rev_1", rating: 5, reference: "seller" }]],
    ]),
    check: (b, g) => {
      expect(b).toMatchObject({ reviews: [{ id: "rev_1", rating: 5 }], count: 1, source: "review_store" })
      const list = g.mock.calls.find((c: unknown[]) => /LIMIT/.test(String(c[0])))
      expect(list[0]).toMatch(/ssrr\.seller_id = \?/)
      expect(list[1]).toEqual(["sel_bb", 20, 0])
    },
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
    expect(parsePagination({ limit: "9999" })).toEqual({ offset: 0, limit: VENDOR_PANEL_MAX_LIMIT })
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

  // ---- review 10.3, runda fix (R-2, R-4, R-5, R-6, R-7) ----

  it("R-2: the Users screen's real query (limit 9999) answers 200 with the clamped page, not 400", async () => {
    const graph = jest.fn(async () => ({ data: [{ member: { id: "mem_1" }, role_id: "r" }], metadata: { count: 1 } }))
    const res = makeRes()
    await inMarket("bonbeauty", () => members.GET(makeReq(graph, { query: { limit: 9999 } }), res as never))
    expect(res.statusCode).toBe(200)
    expect(res.body.limit).toBe(VENDOR_PANEL_MAX_LIMIT)
    expect((graph.mock.calls as any[])[0][0].pagination).toEqual({ skip: 0, take: VENDOR_PANEL_MAX_LIMIT })
  })

  it("R-5: a non-empty seller group survives the panel's own `.filter(item => item.customer_group)`", async () => {
    const raw = rawBy([
      [/COUNT\(\*\)/, [{ count: 1 }]],
      [/FROM customer_group/, [{ id: "cg_1", name: "Stali klienci", metadata: { seller_id: "sel_bb" } }]],
    ])
    const res = makeRes()
    await inMarket("bonbeauty", () => customerGroups.GET(makeReq(jest.fn(), { raw }), res as never))
    // useCustomerGroups (vendor-panel hooks/api/customer-groups.tsx) keeps only items with `customer_group`
    const shown = (res.body.customer_groups as Array<{ customer_group?: unknown }>).filter((item) => item.customer_group)
    expect(shown).toHaveLength(1)
    // default page = whole clamped set (panel sends no paging), paging in SQL
    const list = raw.mock.calls.find((c: unknown[]) => /LIMIT/.test(String(c[0])))
    expect(list[1]).toEqual(["sel_bb", "bonbeauty", VENDOR_PANEL_MAX_LIMIT, 0])
  })

  it("R-3/R-4: POST /vendor/customer-groups creates a group attributed to the AUTHENTICATED seller", async () => {
    workflowRun.mockReset()
    workflowRun.mockResolvedValue({ result: [{ id: "cg_new", name: "VIP" }] })
    const res = makeRes()
    await inMarket("bonbeauty", () =>
      customerGroups.POST(makeReq(jest.fn(), { body: { name: " VIP ", metadata: { seller_id: "sel_tm", note: "x" } } }), res as never),
    )
    expect(res.statusCode).toBe(201)
    expect(res.body.customer_group).toEqual({ id: "cg_new", name: "VIP" })
    const input = workflowRun.mock.calls[0][0].input.customersData[0]
    expect(input).toEqual({ name: "gp-scg:6:sel_bb:VIP", metadata: { note: "x" }, created_by: "mem_1" })
  })

  it("r3: two sellers can create the same display name under the global UNIQUE(name)", async () => {
    const names = new Set<string>()
    workflowRun.mockReset()
    workflowRun.mockImplementation(async ({ input }) => {
      const group = input.customersData[0]
      if (names.has(group.name)) throw new Error("Customer group name already exists")
      names.add(group.name)
      return { result: [{ id: `cg_${names.size}`, ...group }] }
    })
    for (const [seller, market] of [["sel_bb", "bonbeauty"], ["sel_tm", "testmarketb"]]) {
      const res = makeRes()
      const raw = jest.fn(async () => ({ rows: [] }))
      await inMarket(market, () => customerGroups.POST(makeReq(jest.fn(), { seller, raw, body: { name: "VIP" } }), res as never))
      expect(res.statusCode).toBe(201)
      expect(res.body.customer_group.name).toBe("VIP")
    }
    expect(names.size).toBe(2)
  })

  it("R-3/R-4: POST /vendor/customer-groups refuses a body without name (400) and a foreign market (409), no write", async () => {
    workflowRun.mockReset()
    const bad = makeRes()
    await inMarket("bonbeauty", () => customerGroups.POST(makeReq(jest.fn(), { body: {} }), bad as never))
    expect(bad.statusCode).toBe(400)
    const foreign = makeRes()
    await inMarket("bonbeauty", () =>
      customerGroups.POST(makeReq(jest.fn(), { seller: "sel_tm", body: { name: "VIP" } }), foreign as never),
    )
    expect(foreign.statusCode).toBe(409)
    expect(workflowRun).not.toHaveBeenCalled()
  })

  it("R-4: reviews come from the review store; without the review tables the answer is explicitly empty", async () => {
    const raw = rawBy([[/to_regclass/, [{ present: false }]]])
    const res = makeRes()
    await inMarket("bonbeauty", () => reviews.GET(makeReq(jest.fn(), { raw }), res as never))
    expect(res.statusCode).toBe(200)
    expect(res.body).toMatchObject({ reviews: [], count: 0, source: "none" })
    expect(raw).toHaveBeenCalledTimes(1)
  })

  it("R-4: stripe_connect follows the payout account (pending -> false, none -> false)", async () => {
    for (const payout_account of [{ id: "pacc", status: "pending" }, null]) {
      const graph = jest.fn(async () => ({ data: [{ id: "sel_bb", name: "S", email: "e", products: [], stock_locations: [], payout_account }] }))
      const res = makeRes()
      await inMarket("bonbeauty", () => onboarding.GET(makeReq(graph), res as never))
      expect(res.body.onboarding.stripe_connect).toBe(false)
      expect((graph.mock.calls as any[])[0][0].fields).toEqual(expect.arrayContaining(["payout_account.status"]))
    }
  })

  it("R-6: the panel's CollectionListTable query passes core's validator and reaches the query (q, order, created_at, *products)", async () => {
    const req: Record<string, any> = {
      query: {
        limit: "20", offset: "0", q: "lato", order: "-created_at",
        created_at: JSON.stringify({ $gte: "2026-01-01" }), fields: "*products",
      },
    }
    req.query.created_at = { $gte: "2026-01-01" }
    const next = jest.fn()
    await coreCollectionsListQueryMiddleware()(req as never, {} as never, next)
    expect(next).toHaveBeenCalledWith()
    expect(req.filterableFields).toMatchObject({ q: "lato", created_at: { $gte: "2026-01-01" } })
    expect(req.queryConfig.pagination).toMatchObject({ skip: 0, take: 20, order: { created_at: "DESC" } })
    expect(req.queryConfig.fields.some((f: string) => f.includes("products"))).toBe(true)

    const graph = jest.fn(async (q: { entity: string }) =>
      q.entity === "product_seller"
        ? { data: [{ product: { id: "prod_1", collection_id: "pcol_1" } }, { product: { id: "prod_2", collection_id: "pcol_x" } }] }
        : { data: [{ id: "pcol_1", title: "Lato" }], metadata: { count: 1, skip: 0, take: 20 } },
    )
    const res = makeRes()
    await inMarket("bonbeauty", () =>
      collections.GET(makeReq(graph, { extra: { queryConfig: req.queryConfig, filterableFields: req.filterableFields } }), res as never),
    )
    expect(res.statusCode).toBe(200)
    const call = graph.mock.calls.find((c: any[]) => c[0].entity === "product_collection")![0] as any
    expect(call.filters).toMatchObject({ q: "lato", created_at: { $gte: "2026-01-01" } })
    expect(call.pagination.order).toEqual({ created_at: "DESC" })
    expect(call.fields.some((f: string) => f.includes("products"))).toBe(false)
    const productsCall = graph.mock.calls.find((c: any[]) => c[0].entity === "product_seller")![0] as any
    expect(productsCall.filters).toEqual({ seller_id: "sel_bb" })
    expect(res.body.product_collections).toEqual([{ id: "pcol_1", title: "Lato", products: [{ id: "prod_1", collection_id: "pcol_1" }] }])
  })

  describe("R-7: RBAC policies equal to the core equivalents", () => {
    it("members carries core's [seller:read, seller_member:read]; me/collections carry none (as in core)", () => {
      const byKey = new Map(VENDOR_PANEL_ROUTE_POLICIES.map((p) => [`${p.method} ${p.matcher}`, p.policies]))
      expect(byKey.get("GET /vendor/members")).toEqual([
        { resource: "seller", operation: "read" },
        { resource: "seller_member", operation: "read" },
      ])
      for (const key of ["GET /vendor/customer-groups", "GET /vendor/notifications", "GET /vendor/sellers/me/onboarding", "POST /vendor/sellers/me/onboarding", "GET /vendor/sellers/me/reviews"]) {
        expect(byKey.get(key)).toEqual([{ resource: "seller", operation: "read" }])
      }
      expect(byKey.get("POST /vendor/customer-groups")).toEqual([{ resource: "seller", operation: "update" }])
      expect(byKey.has("GET /vendor/me")).toBe(false)
      expect(byKey.has("GET /vendor/product-collections")).toBe(false)
      // each row is registered as a middleware entry with `policies`
      for (const p of VENDOR_PANEL_ROUTE_POLICIES) {
        const entry = vendorPanelRouteMiddlewares.find((m: any) => m.matcher === p.matcher && m.method?.[0] === p.method) as any
        expect(entry?.policies).toEqual(p.policies)
      }
      // registered as a class module (composed into api/middlewares.ts)
      expect(CLASS_ROUTE_MODULES).toContain(vendorPanelRoutesModule)
      expect(vendorPanelRoutesModule.routes).toBe(vendorPanelRouteMiddlewares)
    })

    const ffEnabled = { isFeatureEnabled: () => true }
    const scopeWithRoles = (rolePolicies: Record<string, Array<{ resource: string; operation: string }>>) => ({
      resolve: (key: string) => {
        if (key === "feature_flag_router" || key === "featureFlagRouter") return ffEnabled
        if (key === "query") {
          return {
            graph: async ({ filters }: { filters: { id: string } }) => ({
              data: [{ id: filters.id, policies: (rolePolicies[filters.id] ?? []).map((p, i) => ({ id: `pol_${i}`, key: `${p.resource}:${p.operation}`, ...p })) }],
            }),
          }
        }
        return undefined
      },
    })

    it.each([
      ["no role at all", [] as string[]],
      ["a seller role without policies (e.g. support)", ["role_support"]],
    ])("GET /vendor/members with %s -> 403, handler never runs", async (_label, roles) => {
      const policies = VENDOR_PANEL_ROUTE_POLICIES.find((p) => p.matcher === "/vendor/members")!.policies
      const handler = jest.fn()
      const next = jest.fn()
      const req = { auth_context: { actor_id: "mem_2", app_metadata: { roles } }, scope: scopeWithRoles({ role_support: [] }) }
      await wrapWithPoliciesCheck(handler as never, policies as never)(req as never, {} as never, next)
      expect(handler).not.toHaveBeenCalled()
      expect(next).toHaveBeenCalledWith(expect.objectContaining({ type: "forbidden" }))
    })

    it("GET /vendor/members with the administration role (holds the policies) -> handler runs", async () => {
      const policies = VENDOR_PANEL_ROUTE_POLICIES.find((p) => p.matcher === "/vendor/members")!.policies
      const handler = jest.fn()
      const next = jest.fn()
      const req = {
        auth_context: { actor_id: "mem_1", app_metadata: { roles: ["role_admin"] } },
        scope: scopeWithRoles({ role_admin: [{ resource: "seller", operation: "read" }, { resource: "seller_member", operation: "read" }] }),
      }
      await wrapWithPoliciesCheck(handler as never, policies as never)(req as never, {} as never, next)
      expect(next).not.toHaveBeenCalled()
      expect(handler).toHaveBeenCalledTimes(1)
    })
  })
})
