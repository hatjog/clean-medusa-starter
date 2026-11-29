import commissionSmoke from "../../scripts/commission-smoke"
import { marketContextStorage } from "../../lib/market-context"
import { installRlsPoolHook } from "../../lib/rls-pool-hook"
import { withMedusaExecMarketContext, withSeedMarkets } from "../../lib/medusa-exec-market-context"
import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises"
import { join } from "node:path"
import { tmpdir } from "node:os"
import seedGpCore from "../../scripts/seed-gp-core"
import collectSm2LiveWindow from "../../scripts/collect-sm2-live-window"
import voucherDeliveryProof from "../../scripts/story-1-10-voucher-delivery-proof"
import gpConfigSyncMedia from "../../scripts/gp-config-sync-media"
import gpConfigBackfillSellerColumns from "../../scripts/gp-config-backfill-seller-columns"

const originalEnv = { ...process.env }
beforeEach(() => {
  process.env.GP_INSTANCE_ID = "gp-test"
  delete process.env.GP_MARKET_ID
})
afterEach(() => { process.env = { ...originalEnv } })

function smokeDatabase() {
  const seen: unknown[] = []
  const connection = { query: jest.fn(async () => ({ rows: [] })), end: jest.fn() }
  const client = {
    acquireConnection: jest.fn(async () => connection),
    releaseConnection: jest.fn(), destroyRawConnection: jest.fn(),
  }
  installRlsPoolHook({ client } as never)
  const db = jest.fn(() => {
    const builder = {
      select: () => builder,
      where: () => builder,
      first: async () => {
        seen.push(marketContextStorage.getStore())
        await client.acquireConnection()
        return null
      },
    }
    return builder
  })
  return { db, client, connection, seen }
}

describe("Story 3.4 R-10 medusa exec before acquire", () => {
  it.each(["bonbeauty", "testmarketb"])("real commission-smoke acquires inside explicitly declared %s", async (market) => {
    process.env.GP_MARKET_ID = market
    const { db, connection, seen } = smokeDatabase()
    await expect(commissionSmoke({ container: { resolve: () => db } } as never)).rejects.toThrow("sales channel not found")
    expect(seen).toEqual([expect.objectContaining({ market_id: market, instance_id: "gp-test" })])
    expect(connection.query).toHaveBeenCalledWith("SELECT set_config('app.gp_market_id', $1, false)", [market])
    expect(marketContextStorage.getStore()).toBeUndefined()
  })

  it("real commission-smoke refuses absent market before resolving a database", async () => {
    const resolve = jest.fn()
    await expect(commissionSmoke({ container: { resolve } } as never)).rejects.toMatchObject({ error_code: "GP_SYSTEM_MARKET_CONTEXT_DENIED" })
    expect(resolve).not.toHaveBeenCalled()
  })

  it("config positional scope wins over ambient values and survives await", async () => {
    process.env.GP_MARKET_ID = "unrelated"
    const execute = withMedusaExecMarketContext("config-stage", async (_input: { args?: string[] }) => {
      await Promise.resolve()
      return marketContextStorage.getStore()
    }, "config")
    await expect(execute({ args: ["gp-fixture", "testmarketb"] })).resolves.toMatchObject({ market_id: "testmarketb", instance_id: "gp-fixture" })
    expect(marketContextStorage.getStore()).toBeUndefined()
  })

  it("nested orchestrator scope cannot change market before its stage runs", async () => {
    const stage = jest.fn(async (_input: { args?: string[] }) => undefined)
    const execute = withMedusaExecMarketContext("nested-stage", stage, "config")
    await marketContextStorage.run({ market_id: "bonbeauty", instance_id: "gp-test" }, async () => {
      await expect(execute({ args: ["gp-test", "testmarketb"] })).rejects.toMatchObject({ error_code: "GP_SYSTEM_MARKET_CONTEXT_DENIED" })
    })
    expect(stage).not.toHaveBeenCalled()
  })

  it("config scope flags are relayed as positional scope to existing parsers", async () => {
    const stage = jest.fn(async (_input: { args?: string[] }) => marketContextStorage.getStore())
    const execute = withMedusaExecMarketContext("config-stage", stage, "config")
    await expect(execute({ args: ["--market", "testmarketb", "--dry-run"] })).resolves.toMatchObject({ market_id: "testmarketb", instance_id: "gp-test" })
    expect(stage).toHaveBeenCalledWith({ args: ["gp-test", "testmarketb", "--dry-run"] })
  })

  it.each([
    ["config", ["gp-test", "testmarketb", "force-vendor-overwrite", "--dry-run"], ["gp-test", "testmarketb", "force-vendor-overwrite", "--dry-run"]],
    ["config", ["--instance", "gp-test", "--market", "testmarketb", "force-vendor-overwrite", "--dry-run"], ["gp-test", "testmarketb", "force-vendor-overwrite", "--dry-run"]],
    ["first-market", ["--market", "testmarketb", "backfill-apply"], ["testmarketb", "backfill-apply"]],
    ["first-market", ["--instance=gp-fixture", "--market=testmarketb", "backfill-apply"], ["testmarketb", "backfill-apply"]],
    ["first-market", ["testmarketb", "backfill-apply", "--dry-run"], ["testmarketb", "backfill-apply", "--dry-run"]],
  ] as const)("%s relays canonical scope and preserves remaining args %j", async (mode, args, expected) => {
    const stage = jest.fn(async (_input: { args?: string[] }) => undefined)
    await withMedusaExecMarketContext("stage", stage, mode)({ args: [...args] })
    expect(stage).toHaveBeenCalledWith({ args: [...expected] })
  })

  it("real config media script reads and updates inherited testmarketb without env defaults", async () => {
    delete process.env.GP_MARKET_ID
    delete process.env.GP_INSTANCE_ID
    process.env.GP_DRY_RUN = "false"
    const root = await mkdtemp(join(tmpdir(), "gp-inherited-script-"))
    const marketPath = join(root, "gp-test", "markets", "testmarketb")
    try {
      await mkdir(marketPath, { recursive: true })
      await writeFile(join(marketPath, "products.yaml"), JSON.stringify({ market_id: "testmarketb", products: [{ product_id: "p_b", slug: "product-b", photo_url: "https://fixture.invalid/b.png" }] }))
      process.env.GP_CONFIG_ROOT = root
      const seen: unknown[] = []
      const productService = {
        listProducts: jest.fn(async () => {
          seen.push(marketContextStorage.getStore())
          return [{ id: "p_b", images: [], metadata: { gp: { market_id: "testmarketb" } } }]
        }),
        updateProducts: jest.fn(async () => undefined),
      }
      await marketContextStorage.run({ market_id: "testmarketb", instance_id: "gp-test" }, () => gpConfigSyncMedia({ container: { resolve: () => productService }, args: [] } as never))
      expect(productService.listProducts).toHaveBeenCalledWith({ handle: "product-b" }, { relations: ["images"] })
      expect(productService.updateProducts).toHaveBeenCalledWith("p_b", expect.objectContaining({ thumbnail: "https://fixture.invalid/b.png" }))
      expect(seen).toEqual([expect.objectContaining({ market_id: "testmarketb", instance_id: "gp-test" })])
    } finally {
      await rm(root, { recursive: true, force: true })
    }
  })

  it("real first-market script filters inherited testmarketb without reading all sellers as its scope", async () => {
    delete process.env.GP_MARKET_ID
    delete process.env.GP_INSTANCE_ID
    const service = { list: jest.fn(async () => [
      { id: "seller_a", metadata: { gp: { market_id: "bonbeauty" } } },
      { id: "seller_b", metadata: { gp: { market_id: "testmarketb" } } },
    ]) }
    const summary = await marketContextStorage.run({ market_id: "testmarketb", instance_id: "gp-test" }, () => gpConfigBackfillSellerColumns({ container: { resolve: () => service }, args: [] } as never))
    expect(summary).toMatchObject({ market_id: "testmarketb", scanned: 1 })
  })

  it.each(["", "bad market", "bad;market"])("rejects invalid or missing market %j before entrypoint", async (market) => {
    process.env.GP_MARKET_ID = market
    const stage = jest.fn(async (_input: { args?: string[] }) => undefined)
    await expect(withMedusaExecMarketContext("stage", stage)({})).rejects.toMatchObject({ error_code: "GP_SYSTEM_MARKET_CONTEXT_DENIED" })
    expect(stage).not.toHaveBeenCalled()
  })

  it("seed list is split into separate invocations with only the current market", async () => {
    const seen: unknown[] = []
    const execute = withSeedMarkets("seed", async (input: { args?: string[] }) => {
      seen.push({ args: input.args, market: marketContextStorage.getStore()?.market_id })
    })
    await execute({ args: ["bonbeauty", "testmarketb"] })
    expect(seen).toEqual([
      { args: ["bonbeauty"], market: "bonbeauty" },
      { args: ["testmarketb"], market: "testmarketb" },
    ])
  })

  it("real seed-gp-core opens each fixture transaction in that market", async () => {
    const root = await mkdtemp(join(tmpdir(), "gp-script-context-"))
    const instance = join(root, "gp-test")
    const markets = ["bonbeauty", "testmarketb"]
    const acquired: unknown[] = []
    try {
      await mkdir(instance)
      await writeFile(join(instance, "instance.yaml"), JSON.stringify({ instance_id: "gp-test", markets: markets.map((market) => ({ market_id: market, slug: market, config_path: `${market}.yaml` })) }))
      for (const market of markets) await writeFile(join(instance, `${market}.yaml`), JSON.stringify({ market_id: market, vendors: [] }))
      process.env.GP_CONFIG_ROOT = root
      const service = {
        withTransaction: async (work: (client: unknown) => Promise<unknown>) => {
          acquired.push(marketContextStorage.getStore())
          return work({})
        },
        getMarketBySlug: async () => null,
        findSalesChannelId: async () => "sc_fixture",
        createMarket: async () => ({ id: "m_fixture" }),
        dispose: jest.fn(),
      }
      await seedGpCore({ args: ["gp-test"], container: { resolve: () => service } } as never)
      expect(acquired).toEqual(markets.map((market) => expect.objectContaining({ market_id: market, instance_id: "gp-test" })))
      expect(marketContextStorage.getStore()).toBeUndefined()
    } finally {
      await rm(root, { recursive: true, force: true })
    }
  })

  it.each([
    ["collect-sm2-live-window", collectSm2LiveWindow],
    ["story-1-10-voucher-delivery-proof", voucherDeliveryProof],
  ] as const)("converted %s entry refuses before database or provider access when market is absent", async (_name, execute) => {
    const resolve = jest.fn()
    await expect(execute({ container: { resolve } } as never)).rejects.toMatchObject({ error_code: "GP_SYSTEM_MARKET_CONTEXT_DENIED" })
    expect(resolve).not.toHaveBeenCalled()
  })
})
