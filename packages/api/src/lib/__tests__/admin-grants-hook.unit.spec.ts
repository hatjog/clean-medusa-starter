import knex from "knex"
import { handleRecoveryRead } from "../../api/admin/recovery/route"
import { findActiveGrant, listActiveGrantsForActor, __resetCapabilityCache, CACHE_TTL_MS } from "../capability-grants-repo"
import { resolveAdminMarketContext } from "../admin-market-context"
import { _resetRlsPoolHook, installRlsPoolHook, RlsMarketContextRequiredError } from "../rls-pool-hook"
import { ContainerRegistrationKeys } from "@medusajs/framework/utils"

function harness(granted = true, marketGranted = false) {
  const db = knex({ client: "pg" })
  const queries: Array<{ text: string; values?: unknown[] }> = []
  const driver = { query: jest.fn((sql: any, ...args: any[]) => {
    const q = typeof sql === "string" ? { text: sql, values: args[0] } : sql
    queries.push(q)
    const result = { command: "SELECT", rows: granted && q.text.includes("admin_capability_grants") ? [{ capability: "__super_admin__" }]
      : marketGranted && q.text.includes("admin_market_grants") ? [{ admin_user_id: "admin_test" }] : [] }
    const cb = args.find(a => typeof a === "function")
    if (cb) { cb(null, result); return }
    return Promise.resolve(result)
  }), end: jest.fn() }
  db.client.acquireConnection = async () => driver as any
  db.client.releaseConnection = jest.fn(async () => {})
  db.client.destroyRawConnection = jest.fn()
  installRlsPoolHook(db)
  const req = { auth_context: { actor_id: "admin_test", actor_type: "user" }, query: { market_id: "bonbeauty" }, headers: {},
    scope: { resolve: (key: string) => key === ContainerRegistrationKeys.PG_CONNECTION ? db : console } }
  const res = { statusCode: 200, body: undefined as any, status(code: number) { this.statusCode = code; return this }, json(body: any) { this.body = body; return this } }
  return { db, queries, req, res }
}

describe("R4 shared admin grant bootstrap under installed hook", () => {
  beforeEach(() => { _resetRlsPoolHook(); __resetCapabilityCache() })
  afterEach(() => jest.restoreAllMocks())

  it("recovery permits super admin with cold and expired cache", async () => {
    const h = harness()
    const clock = jest.spyOn(Date, "now").mockReturnValue(1000)
    for (const time of [1000, 1000 + CACHE_TTL_MS + 1]) {
      clock.mockReturnValue(time)
      await handleRecoveryRead(h.req as never, h.res as never, { instanceId: () => "gp-test", queryFor: () => async () => ({ rows: [] }) as any })
      expect(h.res.statusCode).toBe(200)
    }
    expect(h.queries.filter(q => q.text.includes("admin_capability_grants"))).toHaveLength(2)
    expect(h.queries.some(q => q.text === "SET ROLE medusa_store")).toBe(true)
    expect(h.queries.filter(q => q.text === "RESET ROLE")).toHaveLength(2)
    await expect(h.db.client.acquireConnection()).rejects.toBeInstanceOf(RlsMarketContextRequiredError)
  })
  it("recovery denies actor without grants with 403", async () => {
    const h = harness(false)
    await handleRecoveryRead(h.req as never, h.res as never, { queryFor: () => { throw new Error("must not read") } })
    expect(h.res.statusCode).toBe(403)
    expect(h.res.body.code).toBe("recovery_market_forbidden")
    expect(h.queries.filter(q => q.text.startsWith("select")).map(q => q.values?.[0])).toEqual(["admin_test", "admin_test"])
  })
  it("capability checks and listing use actor-scoped fixed reads", async () => {
    const h = harness()
    expect(await findActiveGrant(h.db, "admin_test", "alerts.read")).toBe(true)
    expect(await listActiveGrantsForActor(h.db, "admin_test")).toEqual(["__super_admin__"])
    const reads = h.queries.filter(q => q.text.startsWith("select"))
    expect(reads).toHaveLength(2)
    expect(reads.every(q => q.text.includes('"actor_id" = $1') && q.text.includes('"revoked_at" is null'))).toBe(true)
    expect(reads[0].values).toEqual(["admin_test", "alerts.read", "__super_admin__", 1])
    expect(reads[1].values).toEqual(["admin_test"])
  })
  it("non-super admin market grant read completes under the same exception", async () => {
    const h = harness(false)
    expect(await resolveAdminMarketContext(h.req as never, { intrinsicMarketId: "bonbeauty" })).toMatchObject({ ok: false, status: 403 })
    expect(h.queries.some(q => q.text.includes("admin_market_grants"))).toBe(true)
    expect(h.queries.filter(q => q.text === "RESET ROLE")).toHaveLength(2)
  })
  it("allows a granular market grant without super-admin", async () => {
    const h = harness(false, true)
    expect(await resolveAdminMarketContext(h.req as never, { intrinsicMarketId: "bonbeauty" })).toMatchObject({
      ok: true, is_super_admin: false, market_id: "bonbeauty",
    })
    const read = h.queries.find(q => q.text.includes("admin_market_grants"))
    expect(read?.values).toEqual(["admin_test", "bonbeauty", 1])
    expect(read?.text).toContain('"revoked_at" is null')
    expect(h.queries.filter(q => q.text === "RESET ROLE")).toHaveLength(2)
  })
  it("refuses SQL other than the compiled actor grant query", async () => {
    const h = harness()
    const client = h.db.client as any
    const original = client._query
    client._query = function(c: unknown, q: any) { return original.call(this, c, { ...q, sql: "SELECT * FROM admin_capability_grants" }) }
    expect(await findActiveGrant(h.db, "admin_test", "alerts.read")).toBe(false)
    expect(h.queries.some(q => q.text === "SELECT * FROM admin_capability_grants")).toBe(false)
    expect(client.destroyRawConnection).toHaveBeenCalled()
  })
  it("refuses a second acquire inside the grant read", async () => {
    const h = harness()
    const client = h.db.client as any
    client._query = async () => { await client.acquireConnection(); return { rows: [] } }
    expect(await findActiveGrant(h.db, "admin_test", "alerts.read")).toBe(false)
    expect(client.destroyRawConnection).toHaveBeenCalled()
  })
  it("does not cache a database failure", async () => {
    const h = harness()
    const client = h.db.client as any
    const original = client._query
    client._query = jest.fn().mockRejectedValueOnce(new Error("database unavailable"))
      .mockImplementation(function(this: unknown, ...args: unknown[]) { return original.apply(this, args) })
    expect(await findActiveGrant(h.db, "admin_test", "alerts.read")).toBe(false)
    expect(await findActiveGrant(h.db, "admin_test", "alerts.read")).toBe(true)
  })
})
