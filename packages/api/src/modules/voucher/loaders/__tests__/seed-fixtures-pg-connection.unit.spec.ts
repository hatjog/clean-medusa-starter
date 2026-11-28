/**
 * v1.17.0 Story 3.6 (AD-53 pkt 6, ADR-252, DW-15-382) — loader seeda fixture'ów
 * idzie przez PG_CONNECTION z nośnikiem kontekstu rynku, nie przez własną pulę.
 */
import { describe, it, expect, beforeEach, afterEach, jest } from "@jest/globals"

import voucherSeedFixturesLoader from "../seed-fixtures"
import { marketContextStorage } from "../../../../lib/market-context"
import { isRlsPoolHookInstalled } from "../../../../lib/rls-pool-hook"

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

  it("instaluje hook RLS na PG_CONNECTION przed seedem: SET ROLE + GUC rynku przed pierwszym INSERT-em", async () => {
    const seen: Seen[] = []
    const acquires: Array<string | undefined> = []
    jest.spyOn(console, "log").mockImplementation(() => undefined)
    const knex = fakeKnex(seen, acquires)
    expect(isRlsPoolHookInstalled(knex as never)).toBe(false)
    await voucherSeedFixturesLoader({ container: { __pg_connection__: knex } })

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

  it("hook nie zainstalował się (ensureRlsPoolHook no-op) w trybie strict = nazwany błąd, zero zapytań", async () => {
    process.env.GP_VOUCHER_SEED_STRICT = "1"
    jest.spyOn(console, "error").mockImplementation(() => undefined)
    const seen: Seen[] = []
    let loader: typeof voucherSeedFixturesLoader | undefined
    jest.isolateModules(() => {
      jest.doMock("../../../../lib/rls-observation-mode", () => ({
        ensureRlsPoolHook: async () => undefined,
      }))
      loader = require("../seed-fixtures").default
    })
    await expect(
      loader!({ container: { __pg_connection__: fakeKnex(seen, []) } }),
    ).rejects.toMatchObject({ name: "RlsPoolHookNotInstalledError" })
    expect(seen).toEqual([])
    jest.dontMock("../../../../lib/rls-observation-mode")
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
      voucherSeedFixturesLoader({ container: { __pg_connection__: fakeKnex(seen, []) } }),
    ).rejects.toThrow()
    expect(seen).toEqual([])
  })
})
