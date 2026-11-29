import { afterEach, beforeEach, describe, expect, it, jest } from "@jest/globals"
import { ContainerRegistrationKeys } from "@medusajs/framework/utils"

import GpCoreService from "../service"
import { marketContextStorage } from "../../../lib/market-context"
import { installRlsPoolHook, isRlsPoolHookInstalled } from "../../../lib/rls-pool-hook"

let Pool: ReturnType<typeof jest.spyOn>

function harness(options: { hook?: boolean; fallback?: boolean; fail?: boolean; empty?: boolean } = {}) {
  const knex = require("knex")({ client: "pg", connection: {} })
  const seen: Array<{ sql: string; params?: unknown[]; market?: string; instance?: string }> = []
  const raw = {
    query: async (sql: string, params?: unknown[]) => {
      const ctx = marketContextStorage.getStore()
      seen.push({ sql, params, market: ctx?.market_id, instance: ctx?.instance_id })
      if (/FROM public.sales_channel/.test(sql)) {
        if (options.fail) throw new Error("lookup_failed")
        if (options.empty) return { rows: [], rowCount: 0 }
        if (options.fallback && /metadata/.test(sql)) return { rows: [], rowCount: 0 }
        return { rows: [{ id: options.fallback ? "sc-default" : "sc-market" }], rowCount: 1 }
      }
      return { rows: [], rowCount: 0 }
    },
  }
  const acquire = jest.spyOn(knex.client, "acquireConnection").mockResolvedValue(raw)
  const release = jest.spyOn(knex.client, "releaseConnection").mockResolvedValue(undefined)
  if (options.hook) installRlsPoolHook(knex)
  const resolve = jest.fn((key: string) => {
    if (key === ContainerRegistrationKeys.PG_CONNECTION) return knex
    throw new Error(`unregistered:${key}`)
  })
  const service = new GpCoreService({ resolve, logger: { warn: jest.fn() } }, { instanceId: "gp-test" })
  return { knex, seen, acquire, release, resolve, service }
}

describe("Story 3.6 R4 — gp-core na PG_CONNECTION", () => {
  beforeEach(() => {
    Pool = jest.spyOn(require("pg"), "Pool").mockImplementation(() => {
      throw new Error("private_pool_forbidden")
    })
  })
  afterEach(() => { jest.clearAllMocks() })

  it.each([false, true])("odczyt kanału używa kontenera, roli i rynku; hook=%s", async (hook) => {
    const h = harness({ hook })
    await expect(h.service.findSalesChannelId("bonbeauty")).resolves.toBe("sc-market")
    expect(h.resolve).toHaveBeenCalledWith(ContainerRegistrationKeys.PG_CONNECTION)
    expect(Pool).not.toHaveBeenCalled()
    const index = h.seen.findIndex(({ sql }) => /FROM public.sales_channel/.test(sql))
    expect(h.seen.slice(0, index).some(({ sql }) => sql === "SET ROLE medusa_store")).toBe(true)
    expect(h.seen.slice(0, index).some(({ sql, params }) => /set_config\('app.gp_market_id'/.test(sql) && params?.[0] === "bonbeauty")).toBe(true)
    expect(h.seen.slice(0, index).some(({ sql, params }) => /set_config\('app.gp_instance_id'/.test(sql) && params?.[0] === "gp-test")).toBe(true)
    expect(h.seen[index]).toMatchObject({ market: "bonbeauty", instance: "gp-test", params: ["bonbeauty"] })
    expect(h.acquire).toHaveBeenCalledTimes(1)
    expect(h.release).toHaveBeenCalledTimes(1)
    expect(isRlsPoolHookInstalled(h.knex)).toBe(hook)
    expect(marketContextStorage.getStore()).toBeUndefined()
    await h.knex.destroy()
  })

  it("fallback używa tego samego połączenia, potem czyści kontekst", async () => {
    const h = harness({ fallback: true })
    await expect(h.service.findSalesChannelId("bonbeauty")).resolves.toBe("sc-default")
    expect(h.seen.filter(({ sql }) => /FROM public.sales_channel/.test(sql))).toHaveLength(2)
    expect(h.seen.slice(-3).map(({ sql }) => sql)).toEqual(["RESET app.gp_market_id", "RESET app.gp_instance_id", "RESET ROLE"])
    expect(h.acquire).toHaveBeenCalledTimes(1)
    expect(h.release).toHaveBeenCalledTimes(1)
    await h.knex.destroy()
  })

  it("błąd zachowuje null i zwalnia połączenie po rollback i reset", async () => {
    const h = harness({ fail: true })
    await expect(h.service.findSalesChannelId("bonbeauty")).resolves.toBeNull()
    expect(h.seen.some(({ sql }) => sql === "ROLLBACK")).toBe(true)
    expect(h.seen.slice(-3).map(({ sql }) => sql)).toEqual(["RESET app.gp_market_id", "RESET app.gp_instance_id", "RESET ROLE"])
    expect(h.release).toHaveBeenCalledTimes(1)
    await h.knex.destroy()
  })

  it("brak PG_CONNECTION nie tworzy zastępczej puli", async () => {
    const service = new GpCoreService({ logger: { warn: jest.fn() } }, { instanceId: "gp-test" })
    await expect(service.findSalesChannelId("bonbeauty")).rejects.toMatchObject({ name: "RlsConnectionSourceError" })
    expect(Pool).not.toHaveBeenCalled()
  })

  it("brak obu kanałów nadal zwraca null", async () => {
    const h = harness({ empty: true })
    await expect(h.service.findSalesChannelId("bonbeauty")).resolves.toBeNull()
    expect(h.seen.filter(({ sql }) => /FROM public.sales_channel/.test(sql))).toHaveLength(2)
    expect(h.release).toHaveBeenCalledTimes(1)
    await h.knex.destroy()
  })

  it("brak jawnej instancji odmawia przed acquire zamiast domyślki gp-dev", async () => {
    const original = process.env.GP_INSTANCE_ID
    delete process.env.GP_INSTANCE_ID
    const error = jest.fn()
    try {
      const service = new GpCoreService({ logger: { error } })
      await expect(service.findSalesChannelId("bonbeauty")).rejects.toMatchObject({ name: "SystemMarketContextError" })
      expect(error).toHaveBeenCalledWith("system market context denied", expect.objectContaining({ reason: "instance_id_invalid" }))
      expect(Pool).not.toHaveBeenCalled()
    } finally {
      if (original === undefined) delete process.env.GP_INSTANCE_ID
      else process.env.GP_INSTANCE_ID = original
    }
  })

  it("zachowuje kontekst wywołującego po odczycie innego rynku", async () => {
    const h = harness({ hook: true })
    await marketContextStorage.run({ market_id: "other", instance_id: "gp-test" }, async () => {
      await expect(h.service.findSalesChannelId("bonbeauty")).resolves.toBe("sc-market")
      expect(marketContextStorage.getStore()?.market_id).toBe("other")
    })
    await h.knex.destroy()
  })

  it("health i dispose korzystają ze wspólnej puli i nie zamykają jej", async () => {
    const h = harness({ hook: true })
    const destroy = jest.spyOn(h.knex.client, "destroy")
    const end = jest.fn(async () => undefined)
    ;(h.service as any).corePool_ = { query: async () => ({ rows: [] }), end }
    await marketContextStorage.run({ market_id: "bonbeauty", instance_id: "gp-test" }, async () => {
      await expect(h.service.healthCheck()).resolves.toEqual({ core: true, mercur: true })
    })
    expect(h.resolve).toHaveBeenCalledWith(ContainerRegistrationKeys.PG_CONNECTION)
    await h.service.dispose()
    expect(end).toHaveBeenCalledTimes(1)
    expect(destroy).not.toHaveBeenCalled()
    await expect(h.service.findSalesChannelId("bonbeauty")).resolves.toBe("sc-market")
    expect(Pool).not.toHaveBeenCalled()
    await h.knex.destroy()
  })
})
