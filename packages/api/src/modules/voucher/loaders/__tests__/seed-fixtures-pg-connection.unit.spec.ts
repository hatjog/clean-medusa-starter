/**
 * v1.17.0 Story 3.6 (AD-53 pkt 6, ADR-252, DW-15-382) — loader seeda fixture'ów
 * idzie przez PG_CONNECTION z nośnikiem kontekstu rynku, nie przez własną pulę.
 */
import { describe, it, expect, beforeEach, afterEach, jest } from "@jest/globals"

import voucherSeedFixturesLoader from "../seed-fixtures"
import { marketContextStorage } from "../../../../lib/market-context"
import { mkdtempSync, rmSync } from "node:fs"
import { join } from "node:path"
import { tmpdir } from "node:os"
import { runPostHookTasks } from "../../../../lib/boot/post-hook-tasks"
import { installRlsPoolHook, isRlsPoolHookInstalled } from "../../../../lib/rls-pool-hook"

type Seen = { sql: string; market: string | undefined; instance: string | undefined }

function fakeKnex(seen: Seen[], acquires: Array<string | undefined>) {
  return {
    client: {
      acquireConnection: async () => {
        acquires.push(marketContextStorage.getStore()?.market_id)
        return {
          query: async (sql: string) => {
            const ctx = marketContextStorage.getStore()
            seen.push({ sql, market: ctx?.market_id, instance: ctx?.instance_id })
            return { rows: [], rowCount: 1 }
          },
        }
      },
      releaseConnection: async () => undefined,
    },
  }
}

describe("Story 3.6 — voucher seed-fixtures loader na PG_CONNECTION", () => {
  const env = { ...process.env }
  beforeEach(() => {
    process.env.NODE_ENV = "development"
    process.env.GP_INSTANCE_ID = "gp-test"
    process.env.GP_VOUCHER_SEED_MARKET_ID = "bonbeauty"
    delete process.env.GP_VOUCHER_SEED_STRICT
    delete process.env.GP_RLS_HOOK_OBSERVATION_MODE
  })
  afterEach(() => {
    process.env = { ...env }
    jest.restoreAllMocks()
  })

  it("L3: loader przed F4 nie pobiera połączenia", async () => {
    const seen: Seen[] = [], acquires: Array<string | undefined> = []
    const knex = fakeKnex(seen, acquires)
    await voucherSeedFixturesLoader({ container: { __pg_connection__: knex } })
    expect(acquires).toEqual([])
    expect(seen).toEqual([])
  })

  it.each(["develop", "exec"])("L3: %s wykonuje seed dopiero po F4, z aktywną kontrolą nośnika", async mode => {
    const argv = process.argv
    process.argv = [process.execPath, "/repo/node_modules/@medusajs/cli/cli.js", mode]
    const seen: Seen[] = [], acquires: Array<string | undefined> = []
    const knex = fakeKnex(seen, acquires)
    const container = require("@medusajs/framework").container
    jest.spyOn(container, "resolve").mockImplementation(() => knex)
    const errors = jest.spyOn(console, "error").mockImplementation(() => undefined)
    jest.spyOn(console, "log").mockImplementation(() => undefined)
    try {
      await voucherSeedFixturesLoader({ container: { __pg_connection__: knex } })
      expect(acquires).toEqual([])
      await expect(runPostHookTasks(knex)).rejects.toThrow("GP_RLS_HOOK_NOT_ARMED")
      installRlsPoolHook(knex)
      await runPostHookTasks(knex)
      expect(seen.some(s => /INSERT INTO voucher /.test(s.sql))).toBe(true)
      expect(seen.every(s => s.market === "bonbeauty" && s.instance === "gp-test")).toBe(true)
      expect(errors).not.toHaveBeenCalled()
    } finally { process.argv = argv }
  })

  it("po F4 ustawia rolę i GUC na jednym połączeniu seeda", async () => {
    const seen: Seen[] = []
    const acquires: Array<string | undefined> = []
    jest.spyOn(console, "log").mockImplementation(() => undefined)
    const knex = fakeKnex(seen, acquires)
    expect(isRlsPoolHookInstalled(knex as never)).toBe(false)
    await voucherSeedFixturesLoader({ container: { __pg_connection__: knex } })

    expect(acquires).toEqual([])
    await expect(runPostHookTasks(knex)).rejects.toThrow("GP_RLS_HOOK_NOT_ARMED")
    installRlsPoolHook(knex)
    await runPostHookTasks(knex)
    expect(isRlsPoolHookInstalled(knex as never)).toBe(true)
    expect(acquires).toEqual(["bonbeauty"])
    const firstInsert = seen.findIndex((s) => /INSERT INTO voucher /.test(s.sql))
    const setRole = seen.findIndex((s) => /SET ROLE medusa_store/.test(s.sql))
    const guc = seen.findIndex((s) => /set_config\('app\.gp_market_id'/.test(s.sql))
    expect(firstInsert).toBeGreaterThan(-1)
    expect(setRole).toBeGreaterThan(-1)
    expect(guc).toBeGreaterThan(-1)
    expect(setRole).toBeLessThan(firstInsert)
    expect(guc).toBeLessThan(firstInsert)
    expect(seen.every((s) => s.market === "bonbeauty" && s.instance === "gp-test")).toBe(true)
  })

  it("po loaderze acquire bez kontekstu nadal działa dla bootu i db:migrate:scripts", async () => {
    jest.spyOn(console, "log").mockImplementation(() => undefined)
    const knex = fakeKnex([], [])
    const acquire = knex.client.acquireConnection
    await voucherSeedFixturesLoader({ container: { __pg_connection__: knex } })
    await expect(knex.client.acquireConnection()).resolves.toBeDefined()
    expect(knex.client.acquireConnection).toBe(acquire)
    expect(marketContextStorage.getStore()).toBeUndefined()
  })

  it("seed nie konsumuje startu obserwacji przed middleware z routerem i event busem", async () => {
    const dir = mkdtempSync(join(tmpdir(), "gp-3-6-r2-"))
    try {
      process.env.GP_RLS_HOOK_OBSERVATION_MODE = "1"
      process.env.GP_RLS_HOOK_OBSERVATION_OUT = join(dir, "observation.json")
      process.env.GP_RLS_HOOK_RUNTIME_REGISTRY_OUT = join(dir, "registry.json")
      const collect = jest.fn(() => ({ schema: "gp.runtime-surface-registry/1", surfaces: [] }))
      const templates = jest.fn()
      let localLoader: typeof voucherSeedFixturesLoader
      let observation: typeof import("../../../../lib/rls-observation-mode")
      jest.isolateModules(() => {
        jest.doMock("../../../../lib/runtime-surface-registry", () => ({
          ...jest.requireActual<object>("../../../../lib/runtime-surface-registry"),
          collectRuntimeSurfaceRegistry: collect,
          setRouteTemplates: templates,
        }))
        localLoader = require("../seed-fixtures").default
        observation = require("../../../../lib/rls-observation-mode")
      })
      jest.spyOn(console, "log").mockImplementation(() => undefined)
      const knex = Object.assign(() => undefined, fakeKnex([], []), {
        raw: async (sql: string) => ({ rows: sql.includes("current_database")
          ? [{ name: "gp_mercur_test" }] : [{ stack_role: "live" }] }),
      })
      await localLoader!({ container: { __pg_connection__: knex } })
      expect(collect).not.toHaveBeenCalled()
      const runtime = { router: { stack: [] }, eventBus: {} }
      await observation!.ensureRlsPoolHook(knex, undefined, process.env, runtime)
      expect(collect).toHaveBeenCalledTimes(1)
      expect(collect).toHaveBeenCalledWith({ ...runtime, adminCoreRollout: "off" })
      expect(templates).toHaveBeenCalledTimes(1)
    } finally {
      jest.dontMock("../../../../lib/runtime-surface-registry")
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it("brak PG_CONNECTION w kontenerze w trybie strict = nazwany błąd, nie własna pula", async () => {
    process.env.GP_VOUCHER_SEED_STRICT = "1"
    jest.spyOn(console, "error").mockImplementation(() => undefined)
    await expect(voucherSeedFixturesLoader({ container: {} })).rejects.toMatchObject({
      name: "RlsConnectionSourceError",
    })
  })

  it("brak GP_INSTANCE_ID w trybie strict = odmowa nośnika, zero zapytań", async () => {
    process.env.GP_VOUCHER_SEED_STRICT = "1"
    delete process.env.GP_INSTANCE_ID
    const seen: Seen[] = []
    jest.spyOn(console, "error").mockImplementation(() => undefined)
    await expect(
      (async () => {
        const knex = fakeKnex(seen, [])
        await voucherSeedFixturesLoader({ container: { __pg_connection__: knex } })
        installRlsPoolHook(knex)
        await runPostHookTasks(knex)
      })(),
    ).rejects.toThrow()
    expect(seen).toEqual([])
  })
})
