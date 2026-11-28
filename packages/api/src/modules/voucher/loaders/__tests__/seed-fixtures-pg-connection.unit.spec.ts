/**
 * v1.17.0 Story 3.6 (AD-53 pkt 6, ADR-252, DW-15-382) — loader seeda fixture'ów
 * idzie przez PG_CONNECTION z nośnikiem kontekstu rynku, nie przez własną pulę.
 */
import { describe, it, expect, beforeEach, afterEach, jest } from "@jest/globals"

import voucherSeedFixturesLoader from "../seed-fixtures"
import { marketContextStorage } from "../../../../lib/market-context"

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
  })
  afterEach(() => {
    process.env = { ...env }
    jest.restoreAllMocks()
  })

  it("pozyskuje połączenie z PG_CONNECTION WEWNĄTRZ kontekstu rynku i nie woła set_config sam", async () => {
    const seen: Seen[] = []
    const acquires: Array<string | undefined> = []
    jest.spyOn(console, "log").mockImplementation(() => undefined)
    await voucherSeedFixturesLoader({ container: { __pg_connection__: fakeKnex(seen, acquires) } })

    expect(acquires).toEqual(["bonbeauty"])
    expect(seen.length).toBeGreaterThan(0)
    expect(seen.every((s) => s.market === "bonbeauty" && s.instance === "gp-test")).toBe(true)
    expect(seen.some((s) => /set_config/i.test(s.sql))).toBe(false)
    expect(seen.some((s) => /INSERT INTO voucher /.test(s.sql))).toBe(true)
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
