import { describe, it, expect, jest } from "@jest/globals"
import { marketContextStorage } from "../../lib/market-context"
import { createRlsConnectionSource } from "../../lib/rls-connection-source"
import { withScopedRlsConnection } from "../../lib/rls-scoped-connection"
import { installRlsPoolHook } from "../../lib/rls-pool-hook"

const context = { market_id: "bonbeauty", instance_id: "gp-test" }

function harness(failSql?: string) {
  let role = "owner"
  const gucs: Record<string, unknown> = {}
  const sqls: string[] = []
  const connection = {
    query: async (sql: string, params?: unknown[]) => {
      sqls.push(sql)
      if (sql === failSql) throw new Error(`failure: ${sql}`)
      if (sql === "SET ROLE medusa_store") role = "medusa_store"
      if (sql === "RESET ROLE") role = "owner"
      for (const key of ["app.gp_market_id", "app.gp_instance_id"]) {
        if (sql.includes(`set_config('${key}'`)) gucs[key] = params?.[0]
        if (sql === `RESET ${key}`) delete gucs[key]
      }
      return { rows: [], rowCount: 0 }
    },
  }
  const knex = Object.assign(() => undefined, {
    client: {
      acquireConnection: jest.fn(async () => connection),
      releaseConnection: jest.fn(async () => undefined),
      destroyRawConnection: jest.fn(async () => undefined),
    },
  })
  return { connection, knex, source: createRlsConnectionSource(knex), sqls, gucs, role: () => role }
}

const run = <T>(fn: () => Promise<T>) => marketContextStorage.run(context, fn)

describe("Story 3.6 — scoped RLS bez globalnego hooka", () => {
  it("rola i parametry GUC dotyczą jednego połączenia i są wyczyszczone przed release", async () => {
    const h = harness()
    const result = await run(() => withScopedRlsConnection(h.source, async () => {
      expect(h.role()).toBe("medusa_store")
      expect(h.gucs).toEqual({ "app.gp_market_id": "bonbeauty", "app.gp_instance_id": "gp-test" })
      expect(h.knex.client.releaseConnection).not.toHaveBeenCalled()
      return "seeded"
    }))
    expect(result).toBe("seeded")
    expect(h.knex.client.acquireConnection).toHaveBeenCalledTimes(1)
    expect(h.knex.client.releaseConnection).toHaveBeenCalledTimes(1)
    expect(h.role()).toBe("owner")
    expect(h.gucs).toEqual({})
  })

  it.each([
    "SET ROLE medusa_store",
    "SELECT set_config('app.gp_market_id', $1, false)",
    "SELECT set_config('app.gp_instance_id', $1, false)",
  ])("błąd inicjalizacji %s nie uruchamia operacji i sprząta połączenie", async (sql) => {
    const h = harness(sql)
    const work = jest.fn(async () => undefined)
    await expect(run(() => withScopedRlsConnection(h.source, work))).rejects.toThrow("failure:")
    expect(work).not.toHaveBeenCalled()
    expect(h.sqls).toContain("ROLLBACK")
    expect(h.role()).toBe("owner")
    expect(h.gucs).toEqual({})
    expect(h.knex.client.releaseConnection).toHaveBeenCalledTimes(1)
  })

  it("błąd operacji wykonuje rollback i reset przed zwolnieniem", async () => {
    const h = harness()
    await expect(run(() => withScopedRlsConnection(h.source, async () => {
      throw new Error("insert failed")
    }))).rejects.toThrow("insert failed")
    expect(h.sqls.slice(-4)).toEqual([
      "ROLLBACK", "RESET app.gp_market_id", "RESET app.gp_instance_id", "RESET ROLE",
    ])
    expect(h.gucs).toEqual({})
    expect(h.role()).toBe("owner")
  })

  it("działa także po instalacji hooka przez HTTP bez zmiany metod puli", async () => {
    const h = harness()
    installRlsPoolHook(h.knex as never)
    const acquire = h.knex.client.acquireConnection
    await run(() => withScopedRlsConnection(h.source, async () => {
      expect(h.role()).toBe("medusa_store")
      expect(h.gucs["app.gp_market_id"]).toBe("bonbeauty")
    }))
    expect(h.knex.client.acquireConnection).toBe(acquire)
    expect(h.gucs).toEqual({})
    expect(h.role()).toBe("owner")
    await expect(h.knex.client.acquireConnection()).rejects.toMatchObject({ name: "RlsMarketContextRequiredError" })
  })

  it.each(["RESET app.gp_market_id", "RESET app.gp_instance_id", "RESET ROLE"])(
    "błąd sprzątania %s niszczy połączenie zamiast oddać je do puli", async (sql) => {
      const h = harness(sql)
      await expect(run(() => withScopedRlsConnection(h.source, async () => undefined))).rejects.toThrow("failure:")
      expect(h.knex.client.destroyRawConnection).toHaveBeenCalledTimes(1)
      expect(h.knex.client.releaseConnection).toHaveBeenCalledTimes(1)
      expect(h.connection).toHaveProperty("__knex__disposed")
    },
  )

  it("błąd rollback niszczy połączenie", async () => {
    const h = harness("ROLLBACK")
    await expect(run(() => withScopedRlsConnection(h.source, async () => {
      throw new Error("insert failed")
    }))).rejects.toMatchObject({
      name: "AggregateError",
      errors: [expect.objectContaining({ message: "insert failed" }), expect.objectContaining({ message: "failure: ROLLBACK" })],
    })
    expect(h.knex.client.destroyRawConnection).toHaveBeenCalledTimes(1)
    expect(h.knex.client.releaseConnection).toHaveBeenCalledTimes(1)
  })

  it("bez destroyRawConnection marker zabrania użycia brudnego zasobu po zwrocie do Tarn", async () => {
    const h = harness("RESET ROLE")
    delete (h.knex.client as { destroyRawConnection?: unknown }).destroyRawConnection
    await expect(run(() => withScopedRlsConnection(h.source, async () => undefined))).rejects.toThrow("RESET ROLE")
    expect(h.connection).toHaveProperty("__knex__disposed")
    expect(h.knex.client.releaseConnection).toHaveBeenCalledTimes(1)
  })

  it("czeka na zwrot do puli i propaguje błąd zwolnienia", async () => {
    const h = harness()
    let unlock!: () => void
    h.knex.client.releaseConnection.mockImplementation(async () => {
      await new Promise<void>((resolve) => { unlock = resolve })
    })
    let finished = false
    const pending = run(() => withScopedRlsConnection(h.source, async () => undefined))
      .then(() => { finished = true })
    await new Promise<void>((resolve) => setImmediate(resolve))
    expect(finished).toBe(false)
    unlock()
    await pending
    expect(finished).toBe(true)
    h.knex.client.releaseConnection.mockImplementation(async () => { throw new Error("release failed") })
    await expect(run(() => withScopedRlsConnection(h.source, async () => undefined))).rejects.toThrow("release failed")
  })

  it.each([
    undefined,
    { market_id: "", instance_id: "gp-test" },
    { market_id: "bad market", instance_id: "gp-test" },
    { market_id: "bonbeauty" },
    { market_id: "bonbeauty", instance_id: "bad instance" },
  ])("niepoprawny kontekst %j odmawia przed acquire", async (ctx) => {
    const h = harness()
    await expect(marketContextStorage.run(ctx as never, () =>
      withScopedRlsConnection(h.source, async () => undefined),
    )).rejects.toMatchObject({ name: "RlsMarketContextRequiredError" })
    expect(h.knex.client.acquireConnection).not.toHaveBeenCalled()
  })
})
