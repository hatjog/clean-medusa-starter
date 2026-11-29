import fs from "node:fs/promises"
import path from "node:path"

import { Pool } from "pg"

import GpCoreService from "../../modules/gp-core/service"
import {
  parseArgs,
  seedGpCoreFromFixtures,
} from "../../scripts/seed-gp-core"

// __dirname = packages/api/src/__tests__/modules → 5 levels up = GP/backend root.
// (Was "../../../" which stopped at packages/api, making REPO_ROOT resolve to the
// submodule instead of the monorepo root where infra/ + config/ live.)
const BACKEND_ROOT = path.resolve(__dirname, "../../../../../")
const REPO_ROOT = path.resolve(BACKEND_ROOT, "../..")
const CONFIG_ROOT = path.resolve(BACKEND_ROOT, "../config")
const SQL_PATH = path.resolve(REPO_ROOT, "infra/postgres/init/02-gp-core-tables.sql")

/** Rynki są własnością fixture'a `GP/config/gp-dev/markets`, nie stałą w teście. */
async function countFixtureMarkets(): Promise<number> {
  const entries = await fs.readdir(path.join(CONFIG_ROOT, "gp-dev", "markets"), {
    withFileTypes: true,
  })
  return entries.filter((entry) => entry.isDirectory()).length
}

function replaceDatabaseName(databaseUrl: string, databaseName: string): string {
  const parsed = new URL(databaseUrl)
  parsed.pathname = `/${databaseName}`
  return parsed.toString()
}

/**
 * IZOLACJA BAZY — adres bierze się WYŁĄCZNIE z dedykowanej zmiennej.
 *
 * Do 2026-08-10 stało tu `process.env.DATABASE_URL || "postgres://…/gp_mercur"`.
 * Ten kształt jest cichym sięgnięciem po SERWER deweloperski: nazwa bazy była
 * co prawda podmieniana na `gp_core_test`, ale host, port i poświadczenia
 * pochodziły z bazy roboczej, a `ensureTestDatabase()` zakładało tam bazę bez
 * pytania — przy pustym środowisku suita łączyła się z lokalnym Postgresem
 * DEWELOPERA i wykonywała `DROP SCHEMA` / `DROP TABLE`. Odległość między
 * „skasowało cudzą bazę na tym serwerze" a „skasowało swoją" to jedna literówka
 * w `replaceDatabaseName`, a bramka `integration-tests/setup.js` tego nie
 * widziała, bo jej nośnikiem był sufiks `TEST_TYPE` (`unit` go nie ma).
 *
 * Wzorzec jest ten sam, co w siostrzanych suitach `modules/gp-core/__tests__/`
 * (`gp-core-rls-endpoint-coverage`, `gp-core-customer-scoping-coverage`): jedna
 * dedykowana zmienna, a jej brak = `describe.skip` z komunikatem, NIGDY
 * połączenie z czymkolwiek.
 */
const BASE_DATABASE_URL = process.env.GP_CORE_RLS_TEST_DATABASE_URL
const maybeDescribe = BASE_DATABASE_URL ? describe : describe.skip

if (!BASE_DATABASE_URL) {
  console.warn(
    "NEEDS-LIVE-RUN: gp_core schema/service suite skipped; set GP_CORE_RLS_TEST_DATABASE_URL " +
      "to an ISOLATED Postgres (the suite recreates the `gp_core` schema and the `gp_core_test` database)."
  )
}

const TEST_DATABASE_URL = BASE_DATABASE_URL
  ? replaceDatabaseName(BASE_DATABASE_URL, "gp_core_test")
  : ""
const ADMIN_DATABASE_URL = BASE_DATABASE_URL
  ? replaceDatabaseName(BASE_DATABASE_URL, "postgres")
  : ""

let adminPool: Pool
let testPool: Pool
let service: GpCoreService
let mercurConnection: import("knex").Knex
const eventBus = {
  emit: async (_message: unknown) => undefined,
}

async function ensureTestDatabase() {
  const existing = await adminPool.query<{ datname: string }>(
    "SELECT datname FROM pg_database WHERE datname = $1",
    ["gp_core_test"]
  )

  if (existing.rowCount === 0) {
    await adminPool.query("CREATE DATABASE gp_core_test")
  }
}

async function readSqlFile(): Promise<string> {
  const raw = await fs.readFile(SQL_PATH, "utf8")
  return raw
    .split("\n")
    .filter((line) => !line.trim().startsWith("\\connect"))
    .join("\n")
}

async function resetDatabase() {
  await testPool.query("DROP SCHEMA IF EXISTS gp_core CASCADE")
  await testPool.query("DROP TABLE IF EXISTS public.sales_channel")

  const sql = await readSqlFile()
  await testPool.query(sql)

  await testPool.query(`
    CREATE TABLE public.sales_channel (
      id TEXT PRIMARY KEY,
      name TEXT NOT NULL,
      metadata JSONB DEFAULT '{}'::jsonb
    )
  `)

  await testPool.query("GRANT SELECT ON public.sales_channel TO medusa_store")

  await testPool.query(
    `
      INSERT INTO public.sales_channel (id, name, metadata)
      VALUES
        ('gp-core-test-sc-bonbeauty', 'BonBeauty Channel', '{"gp_market_id":"bonbeauty"}'::jsonb),
        ('gp-core-test-sc-bonevent', 'BonEvent Channel', '{"gp_market_id":"bonevent"}'::jsonb),
        ('gp-core-test-sc-mercur', 'Default Sales Channel', '{}'::jsonb)
    `
  )
}

maybeDescribe("gp_core schema and service", () => {
  beforeAll(async () => {
    adminPool = new Pool({ connectionString: ADMIN_DATABASE_URL })
    await ensureTestDatabase()

    testPool = new Pool({ connectionString: TEST_DATABASE_URL })
    mercurConnection = require("knex")({
      client: "pg", connection: TEST_DATABASE_URL, pool: { min: 0, max: 2 },
    })
    service = new GpCoreService(
      {
        event_bus: eventBus,
        __pg_connection__: mercurConnection,
      },
      {
        databaseUrl: TEST_DATABASE_URL,
        instanceId: "gp-dev",
      }
    )
  })

  beforeEach(async () => {
    await resetDatabase()
  })

  afterAll(async () => {
    await service.dispose()
    await Promise.allSettled([mercurConnection.destroy(), testPool.end(), adminPool.end()])
  })

  it("parseArgs defaults to gp-dev and backend-adjacent config root", () => {
    const result = parseArgs(undefined)
    expect(result.instanceId).toBe("gp-dev")
    expect(result.configRoot).toContain("config")
  })

  it("creates the gp_core tables and named indexes", async () => {
    const tables = await testPool.query<{ table_name: string }>(`
      SELECT table_name
      FROM information_schema.tables
      WHERE table_schema = 'gp_core'
      ORDER BY table_name
    `)

    expect(tables.rows.map((row) => row.table_name)).toEqual([
      "markets",
      "vendor_market_assignments",
      "vendors",
    ])

    const indexes = await testPool.query<{ indexname: string }>(`
      SELECT indexname
      FROM pg_indexes
      WHERE schemaname = 'gp_core'
      ORDER BY indexname
    `)

    expect(indexes.rows.map((row) => row.indexname)).toEqual(
      expect.arrayContaining(["uq_markets_instance_slug", "uq_vma_instance_vendor_market"])
    )
  })

  it("seed creates every fixture market and one assignment per vendor", async () => {
    const expectedMarkets = await countFixtureMarkets()
    const summary = await seedGpCoreFromFixtures(service, {
      instanceId: "gp-dev",
      configRoot: CONFIG_ROOT,
    })

    expect(summary.markets.created).toBe(expectedMarkets)
    // Liczba vendorów jest własnością fixture'a i rośnie z każdym rynkiem; wiążemy
    // ją z faktem domenowym (każdy zaseedowany vendor dostaje DOKŁADNIE jedno
    // przypisanie), a nie z magiczną stałą, która gnije przy dodaniu rynku.
    expect(summary.assignments.created).toBe(summary.vendors.created)
    expect(summary.assignments.created).toBeGreaterThan(0)

    const markets = await service.listMarkets("gp-dev")

    expect(markets).toHaveLength(expectedMarkets)
  })

  it("seed is idempotent across two runs", async () => {
    const expectedMarkets = await countFixtureMarkets()
    const first = await seedGpCoreFromFixtures(service, {
      instanceId: "gp-dev",
      configRoot: CONFIG_ROOT,
    })
    const second = await seedGpCoreFromFixtures(service, {
      instanceId: "gp-dev",
      configRoot: CONFIG_ROOT,
    })

    expect(first.markets.created).toBe(expectedMarkets)
    expect(second.markets.created).toBe(0)
    expect(second.markets.updated).toBe(expectedMarkets)

    const counts = await testPool.query(`
      SELECT
        (SELECT COUNT(*) FROM gp_core.markets) AS markets,
        (SELECT COUNT(*) FROM gp_core.vendors) AS vendors,
        (SELECT COUNT(*) FROM gp_core.vendor_market_assignments) AS assignments
    `)

    // Drugi przebieg NIE MOŻE zwielokrotnić wierszy — to jest właściwy przedmiot
    // tego testu, więc porównujemy do stanu z pierwszego przebiegu.
    expect(counts.rows[0]).toMatchObject({
      markets: String(expectedMarkets),
      vendors: String(first.vendors.created),
      assignments: String(first.assignments.created),
    })
  })

  it("createMarket rejects duplicate slug within one instance", async () => {
    await service.createMarket({
      instance_id: "gp-dev",
      name: "BonBeauty",
      slug: "bonbeauty",
    })

    await expect(
      service.createMarket({
        instance_id: "gp-dev",
        name: "BonBeauty Duplicate",
        slug: "bonbeauty",
      })
    ).rejects.toThrow(/duplicate key value/i)
  })

  it("assignVendorToMarket creates a vendor_market_assignments row", async () => {
    const market = await service.createMarket({
      instance_id: "gp-dev",
      name: "BonBeauty",
      slug: "bonbeauty",
    })
    const vendor = await service.createVendor({
      instance_id: "gp-dev",
      name: "Studio Nova",
    })

    const assignment = await service.assignVendorToMarket({
      instance_id: "gp-dev",
      vendor_id: vendor.id,
      market_id: market.id,
    })

    expect(assignment.market_id).toBe(market.id)
    expect(assignment.vendor_id).toBe(vendor.id)
  })

  it("duplicate assignment hits the unique constraint", async () => {
    const market = await service.createMarket({
      instance_id: "gp-dev",
      name: "BonBeauty",
      slug: "bonbeauty",
    })
    const vendor = await service.createVendor({
      instance_id: "gp-dev",
      name: "Studio Nova",
    })

    await service.assignVendorToMarket({
      instance_id: "gp-dev",
      vendor_id: vendor.id,
      market_id: market.id,
    })

    await expect(
      service.assignVendorToMarket({
        instance_id: "gp-dev",
        vendor_id: vendor.id,
        market_id: market.id,
      })
    ).rejects.toThrow(/duplicate key value/i)
  })

  it("listVendors returns only vendors assigned to the selected market", async () => {
    const marketA = await service.createMarket({
      instance_id: "gp-dev",
      name: "Mercur",
      slug: "mercur",
    })
    const marketB = await service.createMarket({
      instance_id: "gp-dev",
      name: "BonEvent",
      slug: "bonevent",
    })
    const vendorA = await service.createVendor({
      instance_id: "gp-dev",
      name: "MercurJS Store",
    })
    const vendorB = await service.createVendor({
      instance_id: "gp-dev",
      name: "SmakiZabawy",
    })

    await service.assignVendorToMarket({
      instance_id: "gp-dev",
      vendor_id: vendorA.id,
      market_id: marketA.id,
    })
    await service.assignVendorToMarket({
      instance_id: "gp-dev",
      vendor_id: vendorB.id,
      market_id: marketB.id,
    })

    const vendors = await service.listVendors(marketA.id)

    expect(vendors).toHaveLength(1)
    expect(vendors[0].name).toBe("MercurJS Store")
  })

  it("getMarket returns market detail with assignments", async () => {
    await seedGpCoreFromFixtures(service, {
      instanceId: "gp-dev",
      configRoot: CONFIG_ROOT,
    })

    const market = await service.getMarket("bonbeauty", "gp-dev")

    expect(market).not.toBeNull()
    expect(market?.slug).toBe("bonbeauty")
    expect(market?.assignments).toHaveLength(3)
    expect(market?.assignments.map((a) => a.vendor.name).sort()).toEqual(
      ["City Beauty", "KREM i DOTYK", "Studio Nova"]
    )
  })

  it("seed populates sales_channel_id for each market", async () => {
    await seedGpCoreFromFixtures(service, {
      instanceId: "gp-dev",
      configRoot: CONFIG_ROOT,
    })

    const markets = await service.listMarkets("gp-dev")
    const bySlug = Object.fromEntries(markets.map((market) => [market.slug, market]))

    expect(bySlug.bonbeauty.sales_channel_id).toBe("gp-core-test-sc-bonbeauty")
    expect(bySlug.bonevent.sales_channel_id).toBe("gp-core-test-sc-bonevent")
    expect(bySlug.mercur.sales_channel_id).toBe("gp-core-test-sc-mercur")
  })

  it("updateMarket provides a clean mutation entry point for later stories", async () => {
    const market = await service.createMarket({
      instance_id: "gp-dev",
      name: "BonBeauty",
      slug: "bonbeauty",
    })

    const updated = await service.updateMarket(
      { instance_id: "gp-dev", slug: "bonbeauty" },
      {
        status: "published",
        payload_vendor_id: "studio-nova",
      }
    )

    expect(updated.id).toBe(market.id)
    expect(updated.status).toBe("published")
    expect(updated.payload_vendor_id).toBe("studio-nova")
  })
})