import { GET, POST } from "../../admin/operator/alerting/route"
import { _resetRlsPoolHook, installRlsPoolHook, RlsMarketContextRequiredError } from "../../../lib/rls-pool-hook"
import { marketContextStorage } from "../../../lib/market-context"
import { ContainerRegistrationKeys } from "@medusajs/framework/utils"

function harness(markets = ["bonbeauty", "testmarketb"]) {
  const reads: Array<{ table: string; market?: string }> = []
  const queries: unknown[][] = []
  const client = {
    acquireConnection: async () => ({ query: jest.fn(async (...args: unknown[]) => { queries.push(args); return {} }) }),
    releaseConnection: jest.fn(async (_c: unknown) => {}), destroyRawConnection: jest.fn(),
  }
  let broken: string | undefined
  async function execute(table: string, first: boolean, raw: boolean) {
    const connection = await client.acquireConnection()
    try {
      const market = marketContextStorage.getStore()?.market_id
      reads.push({ table, market })
      if (market === broken && table === "operator_multi_vendor_flag_audit") throw new Error("db unavailable")
      return raw ? { rows: [] } : first ? undefined : []
    } finally { await client.releaseConnection(connection) }
  }
  const db: any = (table: string) => {
    let first = false
    const q: any = { then: (ok: any, fail: any) => execute(table, first, false).then(ok, fail) }
    for (const method of ["select", "where", "whereNull", "orderBy", "limit", "insert"]) q[method] = () => q
    q.first = () => { first = true; return q }
    return q
  }
  db.client = client
  db.raw = (sql: string) => execute(sql, false, true)
  const logger = { info: jest.fn(), warn: jest.fn(), error: jest.fn() }
  const scope = { resolve(key: string) {
    if (key === ContainerRegistrationKeys.PG_CONNECTION) return db
    if (key === "gp_market_loader") return { listActive: async () => markets }
    if (key === "logger") return logger
    throw new Error("service unavailable")
  } }
  installRlsPoolHook(db, logger)
  const response = { body: undefined as any, statusCode: 200,
    status(code: number) { this.statusCode = code; return this }, json(body: any) { this.body = body; return this } }
  return { db, reads, queries, client, response, request: { scope, query: {}, method: "GET", path: "/admin/operator/alerting" },
    breakMarket: (market: string) => { broken = market } }
}

describe("3.3 R3 operator alerting with installed hook", () => {
  const env = { ...process.env }
  beforeEach(() => { _resetRlsPoolHook(); process.env.GP_INSTANCE_ID = "gp-test" })
  afterEach(() => { process.env = { ...env } })

  it("GET without market header reads evaluator and global history once in roster anchor", async () => {
    process.env.GP_ALERT_FORCE_FIRE = "nfr_alert_2_5xx_error_rate"
    const h = harness()
    await GET(h.request as never, h.response as never)
    expect(h.response.statusCode).toBe(200)
    expect(h.response.body.firing.map((a: any) => a.id)).toEqual(["nfr_alert_2_5xx_error_rate"])
    expect(h.response.body.per_market).toBeUndefined()
    expect(h.reads.length).toBeGreaterThan(10)
    expect(new Set(h.reads.map(r => r.market))).toEqual(new Set(["bonbeauty"]))
    expect(h.reads.some(r => r.table === "operator_multi_vendor_flag_audit")).toBe(true)
    expect(h.queries).toContainEqual(["SET ROLE medusa_store"])
    expect(h.queries).toContainEqual(["SELECT set_config('app.gp_market_id', $1, false)", ["bonbeauty"]])
    expect(h.queries).toContainEqual(["SELECT set_config('app.gp_instance_id', $1, false)", ["gp-test"]])
    expect(h.queries.filter(q => q[0] === "RESET ROLE")).toHaveLength(h.reads.length)
    await expect(h.client.acquireConnection()).rejects.toBeInstanceOf(RlsMarketContextRequiredError)
  })
  it("POST with multiple roster markets writes one global tick and firing row", async () => {
    process.env.GP_ALERT_FORCE_FIRE = "nfr_alert_2_5xx_error_rate"
    const h = harness()
    await POST(h.request as never, h.response as never)
    expect(h.response.body).toMatchObject({ firing_count: 1, auto_rollbacks: 0, triggered_by: "manual", status: "pass" })
    expect(h.response.body.per_market).toBeUndefined()
    expect(h.reads.filter(r => r.table === "operator_alert_evaluator_tick_history").map(r => r.market)).toEqual(["bonbeauty"])
    expect(h.reads.filter(r => r.table === "operator_alert_firing_history")).toHaveLength(1)
    await expect(h.client.acquireConnection()).rejects.toBeInstanceOf(RlsMarketContextRequiredError)
  })
  it("empty roster refuses work rather than reading without a market", async () => {
    const h = harness([])
    await expect(GET(h.request as never, h.response as never)).rejects.toMatchObject({ error_code: "GP_SYSTEM_MARKET_ROSTER_EMPTY" })
    expect(h.reads).toEqual([])
  })
  it("failed anchor is explicit and cannot become a successful empty result", async () => {
    const h = harness(); h.breakMarket("bonbeauty")
    await expect(GET(h.request as never, h.response as never)).rejects.toThrow("db unavailable")
    expect(h.response.body).toBeUndefined()
  })
  it("POST failure writes one failed heartbeat without retrying other markets", async () => {
    const h = harness(); h.breakMarket("bonbeauty")
    await expect(POST(h.request as never, h.response as never)).rejects.toThrow("db unavailable")
    expect(h.response.body).toBeUndefined()
    expect(new Set(h.reads.map(r => r.market))).toEqual(new Set(["bonbeauty"]))
    expect(h.reads.filter(r => r.table === "operator_alert_evaluator_tick_history")).toHaveLength(1)
    await expect(h.client.acquireConnection()).rejects.toBeInstanceOf(RlsMarketContextRequiredError)
  })
})
