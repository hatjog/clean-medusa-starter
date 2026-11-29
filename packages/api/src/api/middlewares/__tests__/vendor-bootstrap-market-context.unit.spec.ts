import { marketContextStorage } from "../../../lib/market-context"
import { installRlsPoolHook } from "../../../lib/rls-pool-hook"
const resolveSeller = jest.fn()
jest.mock("../../../lib/http-market-context", () => ({
  ...jest.requireActual("../../../lib/http-market-context"),
  resolveSellerMarketId: (...a: unknown[]) => resolveSeller(...a),
}))
jest.mock("../../../lib/rls-observation-mode", () => ({
  ensureRlsPoolHook: jest.fn(async (db) => { installRlsPoolHook(db) }),
}))
import { vendorEarlyAuthMiddleware, vendorMarketContextMiddleware, vendorMarketGuardMiddleware } from "../vendor"
import { POST as selectSeller } from "@mercurjs/core/api/vendor/sellers/select/route"

const originalInstance = process.env.GP_INSTANCE_ID
beforeEach(() => { process.env.GP_INSTANCE_ID = "gp-test"; resolveSeller.mockReset() })
afterAll(() => { if (originalInstance === undefined) delete process.env.GP_INSTANCE_ID; else process.env.GP_INSTANCE_ID = originalInstance })
function fixture(path = "/vendor/sellers", selected?: string) {
  const acquisitions: string[] = []
  const connection = { query: jest.fn().mockResolvedValue(undefined), end: jest.fn() }
  const db = { client: { acquireConnection: jest.fn(async () => {
    acquisitions.push(marketContextStorage.getStore()?.market_id ?? "MISSING")
    return connection
  }), releaseConnection: jest.fn(), destroyRawConnection: jest.fn() } }
  installRlsPoolHook(db as never)
  const rows = [
    { id: "sm_a", member_id: "mem_a", seller_id: "sel_a", seller: { metadata: { gp: { market_id: "bonbeauty" } } } },
    { id: "sm_b", member_id: "mem_a", seller_id: "sel_b", seller: { metadata: { gp: { market_id: "testmarketb" } } } },
    { id: "sm_foreign", member_id: "mem_other", seller_id: "sel_other", seller: { metadata: { gp: { market_id: "testmarketb" } } } },
    { id: "sm_outside", member_id: "mem_a", seller_id: "sel_outside", seller: { metadata: { gp: { market_id: "outside_market" } } } },
    { id: "sm_missing", member_id: "mem_a", seller_id: "sel_missing", seller: { metadata: { gp: { market_id: null } } } },
  ]
  const graph = jest.fn(async ({ filters }) => {
    await db.client.acquireConnection()
    return { data: rows.filter((r) => r.member_id === filters.member_id && (!filters.seller_id || r.seller_id === filters.seller_id)) }
  })
  const req: any = {
    originalUrl: path, method: path.endsWith("select") ? "POST" : "GET", query: {},
    body: selected ? { seller_id: selected } : {}, validatedBody: { seller_id: selected },
    session: {}, auth_context: { actor_type: "member", actor_id: "mem_a" }, get: () => undefined,
    scope: { resolve: (key: string) => ({ __pg_connection__: db, query: { graph },
      logger: { error: jest.fn() }, gp_market_loader: { listActive: async () => ["bonbeauty", "testmarketb"] } } as any)[key] },
  }
  const res = { body: undefined as any, statusCode: 200, json(b: any) { this.body = b; return this }, status(c: number) { this.statusCode = c; return this } }
  resolveSeller.mockImplementation(async (_db, id) => id === "sel_a" ? "bonbeauty" : "testmarketb")
  return { req, res, graph, acquisitions, connection }
}
describe("Story 3.4 R-9 bootstrap real handler paths under hook", () => {
  it("terminated sellers are excluded before global pagination while suspended and pending sellers remain", async () => {
    for (const market of ["bonbeauty", "testmarketb"]) {
      const f = fixture()
      const read = f.graph.getMockImplementation()!
      f.graph.mockImplementation(async (arg) => {
        const { data } = await read(arg)
        return { data: [
          ...data,
          ...["terminated", "suspended", "pending_approval"].map((status) => ({
            id: status === "terminated" ? "sm_0_terminated" : `sm_${status}`,
            member_id: "mem_a", seller_id: `sel_${status}`,
            seller: { status, metadata: { gp: { market_id: market } } },
          })),
        ] }
      })
      // A terminated row would sort before this page, shifting its contents.
      f.req.query = { offset: "1", limit: "2" }
      await vendorMarketContextMiddleware(f.req, f.res as never, jest.fn())
      expect(f.res.body.seller_members.map((r: any) => r.seller_id)).toEqual([
        "sel_b", "sel_pending_approval",
      ])
      expect(f.res.body.count).toBe(4)
      expect(f.acquisitions).toEqual(["bonbeauty", "testmarketb"])
      f.req.query = { offset: "3", limit: "1" }
      await vendorMarketContextMiddleware(f.req, f.res as never, jest.fn())
      expect(f.res.body.seller_members.map((r: any) => r.seller_id)).toEqual(["sel_suspended"])
      expect(f.res.body.count).toBe(4)
    }
  })
  it("empty roster refuses before membership query", async () => {
    const f = fixture(); const resolve = f.req.scope.resolve
    f.req.scope.resolve = (key: string) => key === "gp_market_loader" ? { listActive: async () => [] } : resolve(key)
    await vendorMarketContextMiddleware(f.req, f.res as never, jest.fn())
    expect(f.res.statusCode).toBe(409)
    expect(f.graph).not.toHaveBeenCalled()
    expect(f.acquisitions).toEqual([])
  })
  it("bootstrap pagination is global across markets and invalid input refuses before query", async () => {
    const f = fixture(); f.req.query = { offset: "1", limit: "1" }
    await vendorMarketContextMiddleware(f.req, f.res as never, jest.fn())
    expect(f.res.body.seller_members.map((r: any) => r.seller_id)).toEqual(["sel_b"])
    expect(f.res.body).toMatchObject({ count: 2, offset: 1, limit: 1 })
    const bad = fixture(); bad.req.query = { limit: "Infinity" }
    await vendorMarketContextMiddleware(bad.req, bad.res as never, jest.fn())
    expect(bad.res.statusCode).toBe(400)
    expect(bad.graph).not.toHaveBeenCalled()
  })
  it("member login without seller lists only own memberships across both roster markets before every acquire", async () => {
    const f = fixture()
    const next = jest.fn()
    await vendorMarketContextMiddleware(f.req, f.res as never, next)
    expect(next).not.toHaveBeenCalled()
    expect(f.res.body.seller_members.map((r: any) => r.seller_id)).toEqual(["sel_a", "sel_b"])
    expect(f.res.body.count).toBe(2)
    expect(f.acquisitions).toEqual(["bonbeauty", "testmarketb"])
    expect(f.graph.mock.calls.every(([arg]) => arg.filters.member_id === "mem_a")).toBe(true)
    expect(marketContextStorage.getStore()).toBeUndefined()
  })
  it.each(["sel_a", "sel_b"])("GET sellers with header/session %s still enumerates the member roster", async (seller) => {
    const f = fixture(); f.req.get = () => seller
    f.req.session.seller_id = seller
    await vendorMarketContextMiddleware(f.req, f.res as never, jest.fn())
    expect(f.res.body.seller_members.map((r: any) => r.seller_id)).toEqual(["sel_a", "sel_b"])
    expect(f.acquisitions).toEqual(["bonbeauty", "testmarketb"])
  })
  it("single-market roster excludes other-market and marketless own memberships from rows and count", async () => {
    const f = fixture(); const resolve = f.req.scope.resolve
    f.req.scope.resolve = (key: string) => key === "gp_market_loader" ? { listActive: async () => ["bonbeauty"] } : resolve(key)
    await vendorMarketContextMiddleware(f.req, f.res as never, jest.fn())
    expect(f.res.body.seller_members.map((r: any) => r.seller_id)).toEqual(["sel_a"])
    expect(f.res.body.count).toBe(1)
    expect(f.acquisitions).toEqual(["bonbeauty"])
  })
  it.each(["bonbeauty", "testmarketb"])("failed roster market %s refuses the whole listing after attempting both markets", async (failedMarket) => {
    const f = fixture()
    const read = f.graph.getMockImplementation()!
    f.graph.mockImplementation(async (arg) => {
      if (marketContextStorage.getStore()?.market_id === failedMarket) {
        throw new Error("membership query failed")
      }
      return read(arg)
    })
    const next = jest.fn()
    await vendorMarketContextMiddleware(f.req, f.res as never, next)
    expect(f.graph).toHaveBeenCalledTimes(2)
    expect(f.res.statusCode).toBe(409)
    expect(f.res.body.code).toBe("GP_VENDOR_MARKET_CONTEXT_REQUIRED")
    expect(f.res.body).not.toHaveProperty("seller_members")
    expect(f.res.body).not.toHaveProperty("count")
    expect(next).not.toHaveBeenCalled()
    expect(marketContextStorage.getStore()).toBeUndefined()
  })
  it("POST seller onboarding retains upstream allowUnregistered auth; GET and select do not bypass", async () => {
    const f = fixture(); f.req.method = "POST"; f.req.auth_context = undefined
    const next = jest.fn()
    await vendorEarlyAuthMiddleware(f.req, f.res as never, next)
    await vendorMarketContextMiddleware(f.req, f.res as never, next)
    vendorMarketGuardMiddleware(f.req, f.res as never, next)
    expect(next).toHaveBeenCalledTimes(3)
    expect(f.graph).not.toHaveBeenCalled()
    expect(resolveSeller).not.toHaveBeenCalled()
  })
  it.each(["sel_a", "sel_b", "sel_other"])("select actual Mercur handler uses body %s before acquire and preserves authorization", async (seller) => {
    const f = fixture("/vendor/sellers/select", seller)
    f.req.get = () => "sel_a"
    let outcome: Promise<unknown> | undefined
    await vendorMarketContextMiddleware(f.req, f.res as never, () => {
      vendorMarketGuardMiddleware(f.req, f.res as never, () => {
        outcome = selectSeller(f.req, f.res as never)
        outcome!.catch(() => undefined)
      })
    })
    if (seller === "sel_other") await expect(outcome).rejects.toThrow("not a member")
    else { await outcome; expect(f.req.session).toEqual({ seller_id: seller }); expect(f.res.body).toEqual({ success: true }) }
    expect(f.acquisitions).toEqual([seller === "sel_a" ? "bonbeauty" : "testmarketb"])
  })
})
