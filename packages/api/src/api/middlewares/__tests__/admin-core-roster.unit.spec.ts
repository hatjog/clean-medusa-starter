import { mkdtempSync, mkdirSync, writeFileSync, rmSync, unlinkSync } from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"
import { createAdminCoreMarketMiddleware } from "../admin-core"
import { ADMIN_SUPER_ADMIN_GRANT_SQL } from "../../../lib/rls-pool-hook"
import { marketContextStorage } from "../../../lib/market-context"

describe("3.3 R3 admin uses the real instance roster", () => {
  const env = { ...process.env }
  let root: string
  beforeEach(() => {
    root = mkdtempSync(path.join(tmpdir(), "gp-admin-roster-"))
    process.env.GP_CONFIG_ROOT = root
    process.env.GP_INSTANCE_ID = "gp-test"
    const base = path.join(root, "gp-test")
    mkdirSync(path.join(base, "markets", "bonbeauty"), { recursive: true })
    writeFileSync(path.join(base, "instance.yaml"), "markets:\n  - market_id: bonbeauty\n")
    writeFileSync(path.join(base, "markets", "bonbeauty", "market.yaml"), "market_id: bonbeauty\n")
  })
  afterEach(() => { process.env = { ...env }; rmSync(root, { recursive: true, force: true }) })

  async function request(market = "bonbeauty") {
    const raw = jest.fn((sql: string) => {
      const p = Promise.resolve({ rows: sql === ADMIN_SUPER_ADMIN_GRANT_SQL ? [{ granted: 1 }] : [] }) as any
      p.toSQL = () => ({ toNative: () => ({ sql }) })
      return p
    })
    const response = { statusCode: 200, status(c: number) { this.statusCode = c; return this }, json: jest.fn() }
    const next = jest.fn(() => expect(marketContextStorage.getStore()).toMatchObject({ market_id: market, instance_id: "gp-test" }))
    await createAdminCoreMarketMiddleware({ isEnabled: () => true, resolveDb: () => ({ raw }) })({
      originalUrl: "/admin/stores", headers: { "x-gp-market-id": market },
      auth_context: { actor_id: "user_1", actor_type: "user" },
      scope: { resolve: () => { throw new Error("no injected loader") } },
    } as never, response as never, next)
    return { response, next, raw }
  }

  it("allows roster market with empty market_runtime_config (live regression)", async () => {
    const h = await request()
    expect(h.next).toHaveBeenCalledTimes(1)
    expect(h.response.statusCode).toBe(200)
    expect(h.raw.mock.calls.map(c => c[0])).toEqual([ADMIN_SUPER_ADMIN_GRANT_SQL])
  })
  it("refuses market outside the roster even for super admin", async () => {
    const h = await request("zzz")
    expect(h.next).not.toHaveBeenCalled(); expect(h.response.statusCode).toBe(403)
  })
  it("refuses registry market missing from projection", async () => {
    unlinkSync(path.join(root, "gp-test", "markets", "bonbeauty", "market.yaml"))
    const h = await request()
    expect(h.next).not.toHaveBeenCalled(); expect(h.response.statusCode).toBe(403)
  })
  it("refuses unreadable instance roster", async () => {
    process.env.GP_CONFIG_ROOT = path.join(root, "missing")
    const h = await request()
    expect(h.next).not.toHaveBeenCalled(); expect(h.response.statusCode).toBe(403)
  })
  it("incomplete instance roster fails closed like system jobs even for a present market", async () => {
    writeFileSync(path.join(root, "gp-test", "instance.yaml"), "markets:\n  - market_id: bonbeauty\n  - market_id: missing\n")
    const h = await request()
    expect(h.next).not.toHaveBeenCalled(); expect(h.response.statusCode).toBe(403)
  })
})
