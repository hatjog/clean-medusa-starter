import script, { backfillSellerMarkets } from "../../scripts/backfill-seller-markets"
import { marketContextStorage } from "../../lib/market-context"
import { installRlsPoolHook } from "../../lib/rls-pool-hook"
import { mkdtemp, writeFile, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
jest.mock("../../lib/rls-observation-mode", () => ({ ensureRlsPoolHook: jest.fn(async (db) => installRlsPoolHook(db)) }))

function fixture() {
  const rows = [
    { id: "a", handle: "gp-smoke-vendor-a", market_id: null as string | null, metadata: { arbitrary: "keep", gp: { name: "keep" } } },
    { id: "b", handle: "gp-smoke-vendor-b", market_id: null as string | null, metadata: {} },
    { id: "unknown", handle: "unmapped", market_id: null as string | null, metadata: {} },
  ]
  const writes: string[] = []
  const scopes: string[] = []
  const connection = { query: jest.fn().mockResolvedValue(undefined), end: jest.fn() }
  const db: any = {
    client: { acquireConnection: jest.fn(async () => connection), releaseConnection: jest.fn(), destroyRawConnection: jest.fn() },
    raw: async (sql: string, values: string[] = []) => {
      await db.client.acquireConnection()
      const market = marketContextStorage.getStore()?.market_id
      if (!market) throw new Error("missing carrier before SQL")
      scopes.push(market)
      if (sql.includes("FOR UPDATE")) return { rows: rows.filter((s) => s.id === values[0]) }
      if (sql.includes("UPDATE seller")) {
        const row = rows.find((s) => s.id === values[1])!
        expect(market).toBe(values[0])
        if (!row.market_id) {
          row.market_id = values[0]; row.metadata = { ...row.metadata, gp: { ...(row.metadata as any).gp, market_id: market } }
          writes.push(row.id); return { rows: [{ id: row.id }] }
        }
        return { rows: [] }
      }
      return { rows: rows.map((s) => ({ ...s })) }
    },
    transaction: async (work: Function) => work(db),
  }
  const rawAcquire = db.client.acquireConnection
  installRlsPoolHook(db)
  const plan = { instance_id: "gp-test", assignments: [
    { handle: "gp-smoke-vendor-a", market_id: "bonbeauty" },
    { handle: "gp-smoke-vendor-b", market_id: "testmarketb" },
  ] }
  return { db, rows, writes, scopes, plan, rawAcquire }
}
describe("Story 3.4 R-7 seller market backfill", () => {
  it.each([false, true])("real script apply=%s measures gaps using actual positional CLI arguments", async (apply) => {
    const f = fixture(); const dir = await mkdtemp(join(tmpdir(), "seller-market-"))
    const previous = process.env.GP_INSTANCE_ID; process.env.GP_INSTANCE_ID = "gp-test"
    const output = jest.spyOn(console, "log").mockImplementation(() => undefined)
    try {
      await writeFile(join(dir, "plan.json"), JSON.stringify(f.plan))
      const result = await script({ args: [join(dir, "plan.json"), ...(apply ? ["apply=true"] : [])], container: { resolve: (key: string) => key === "__pg_connection__" ? f.db : { error: jest.fn() } } } as never)
      expect(result).toMatchObject({ apply, missing_before: 3, missing_after: apply ? 1 : 3, planned: 2, updated: apply ? 2 : 0, unmapped_missing_ids: ["unknown"] })
      expect(f.writes).toEqual(apply ? ["a", "b"] : [])
    } finally {
      await rm(dir, { recursive: true }); output.mockRestore()
      if (previous === undefined) delete process.env.GP_INSTANCE_ID; else process.env.GP_INSTANCE_ID = previous
    }
  })
  it("both markets are explicit before acquire; merges metadata, reports remaining gaps and is idempotent", async () => {
    const f = fixture()
    const first = await backfillSellerMarkets(f.db, f.plan, true)
    expect(first).toMatchObject({ missing_before: 3, missing_after: 1, updated: 2, unmapped_missing_ids: ["unknown"] })
    expect(f.rows[0].metadata).toEqual({ arbitrary: "keep", gp: { name: "keep", market_id: "bonbeauty" } })
    expect(f.rows[1].market_id).toBe("testmarketb")
    expect(f.scopes).toContain("testmarketb")
    expect((await backfillSellerMarkets(f.db, f.plan, true)).updated).toBe(0)
    expect(f.writes).toEqual(["a", "b"])
    expect(marketContextStorage.getStore()).toBeUndefined()
  })
  it("conflicting mapping refuses all writes instead of overwriting a seller market", async () => {
    const f = fixture(); f.rows[1].market_id = "bonbeauty"
    await expect(backfillSellerMarkets(f.db, f.plan, true)).rejects.toThrow("GP_SELLER_MARKET_CONFLICT")
    expect(f.writes).toEqual([])
  })
  it("ambiguous or empty source refuses without guessing", async () => {
    const f = fixture()
    await expect(backfillSellerMarkets(f.db, { ...f.plan, assignments: [] }, true)).rejects.toThrow("GP_SELLER_MARKET_PLAN_REQUIRED")
    expect(f.rawAcquire).not.toHaveBeenCalled()
    await expect(backfillSellerMarkets(f.db, { ...f.plan, assignments: [{ handle: "unknown-handle", market_id: "bonbeauty" }] }, true)).rejects.toThrow("TARGET_AMBIGUOUS")
    expect(f.writes).toEqual([])
  })
})
