import { EventEmitter } from "node:events"
import { afterEach, describe, expect, it, jest } from "@jest/globals"
jest.mock("@medusajs/medusa/api/store/carts/[id]/line-items/route", () => ({ POST: jest.fn() }))
jest.mock("@medusajs/framework/utils", () => {
  const actual = jest.requireActual<any>("@medusajs/framework/utils")
  return { ...actual, ModulesSdkUtils: { ...actual.ModulesSdkUtils, createPgConnection: jest.fn() } }
})

const { ModulesSdkUtils } = require("@medusajs/framework/utils") as typeof import("@medusajs/framework/utils")
const { POST: nativePost } = require("@medusajs/medusa/api/store/carts/[id]/line-items/route") as typeof import("@medusajs/medusa/api/store/carts/[id]/line-items/route")
const { POST } = require("../../store/carts/[id]/line-items/route") as typeof import("../../store/carts/[id]/line-items/route")
const { voucherLineQuantityGuardMiddleware } = require("../voucher-line-quantity-guard") as typeof import("../voucher-line-quantity-guard")

function deferred() {
  let resolve!: () => void
  const promise = new Promise<void>((done) => { resolve = done })
  return { promise, resolve }
}

function harness() {
  let locked = false
  const releaseConnection = jest.fn(async () => undefined)
  const connection = { query: jest.fn(async (sql: string) => {
    if (sql.includes("pg_try_advisory_lock")) { locked = true; return { rows: [{ locked: true }] } }
    if (sql.includes("pg_advisory_unlock")) locked = false
    return { rows: [] }
  }) }
  jest.spyOn(ModulesSdkUtils, "createPgConnection").mockReturnValue({
    client: { acquireConnection: async () => connection, releaseConnection },
  } as never)
  const res = Object.assign(new EventEmitter(), { destroyed: false, writableEnded: false,
    status: jest.fn().mockReturnThis(), json: jest.fn().mockReturnThis(),
  })
  const row = { product_metadata: { gp: { entitlement_profile: { profile_id: "p1" } } }, existing_quantity: 0 }
  const raw = jest.fn(async (_sql: string, _bindings: unknown[]) => ({ rows: [row] }))
  const db = { raw, client: { config: { connection: "postgres://localhost/gp_mercur_pg_test" } } }
  const req = { originalUrl: "/store/carts/cart_1/line-items", params: { id: "cart_1" },
    body: { variant_id: "var_1", quantity: 1 }, scope: { resolve: () => db },
  }
  const abort = () => { res.destroyed = true; res.emit("close") }
  const run = async () => {
    let handler: Promise<void> | undefined
    await voucherLineQuantityGuardMiddleware(req as never, res as never, () => {
      handler = POST(req as never, res as never)
      // Attach rejection handling immediately, before the middleware settles.
      void handler.catch(() => undefined)
    })
    await handler
  }
  return { req, res, raw, row, run, abort, releaseConnection, isLocked: () => locked }
}

afterEach(() => { jest.restoreAllMocks(); jest.clearAllMocks(); jest.mocked(nativePost).mockReset() })

describe("6.3 live F-1/F-2 — blokada obejmuje handler, niezależnie od gniazda", () => {
  it("F-1: close podczas handlera utrzymuje blokadę aż do zapisu, bez finish", async () => {
    const h = harness()
    const entered = deferred()
    const write = deferred()
    jest.mocked(nativePost).mockImplementation(async () => { entered.resolve(); await write.promise })
    const running = h.run()
    await Promise.race([entered.promise, running.then(() => { throw new Error("handler_not_entered") })])
    h.abort()
    const heldDuringWrite = h.isLocked()
    write.resolve()
    await running
    expect(heldDuringWrite).toBe(true)
    expect(h.isLocked()).toBe(false)
    expect(h.releaseConnection).toHaveBeenCalledTimes(1)
  })

  it("F-2: close po acquire przed ponownym odczytem nie zostawia blokady ani połączenia", async () => {
    const h = harness()
    h.raw.mockImplementation(async () => { if (h.isLocked()) h.abort(); return { rows: [h.row] } })
    jest.mocked(nativePost).mockResolvedValue(undefined)
    await h.run()
    expect(h.res.destroyed).toBe(true)
    expect(nativePost).toHaveBeenCalledWith(h.req, h.res)
    expect(h.isLocked()).toBe(false)
    expect(h.releaseConnection).toHaveBeenCalledTimes(1)
  })

  it("błąd handlera po close propaguje się i zwalnia blokadę dokładnie raz", async () => {
    const h = harness()
    const error = new Error("workflow_write_failed")
    jest.mocked(nativePost).mockImplementation(async () => { h.abort(); throw error })
    await expect(h.run()).rejects.toBe(error)
    expect(h.isLocked()).toBe(false)
    expect(h.releaseConnection).toHaveBeenCalledTimes(1)
  })

  it("błąd odczytu pod blokadą zwalnia połączenie i nie uruchamia handlera", async () => {
    const h = harness()
    const error = new Error("quantity_read_failed")
    h.raw.mockImplementation(async () => { if (h.isLocked()) throw error; return { rows: [h.row] } })
    await expect(h.run()).rejects.toBe(error)
    expect(nativePost).not.toHaveBeenCalled()
    expect(h.isLocked()).toBe(false)
    expect(h.releaseConnection).toHaveBeenCalledTimes(1)
  })

  it("odmowa quantity pod blokadą zwalnia połączenie bez uruchomienia handlera", async () => {
    const h = harness()
    h.raw.mockImplementation(async () => ({ rows: [{ ...h.row, existing_quantity: h.isLocked() ? 1 : 0 }] }))
    await h.run()
    expect(h.res.status).toHaveBeenCalledWith(400)
    expect(nativePost).not.toHaveBeenCalled()
    expect(h.isLocked()).toBe(false)
    expect(h.releaseConnection).toHaveBeenCalledTimes(1)
  })

  it.each(["/store/carts/cart_%31/line-items", "/STORE/CARTS/cart_1/LINE-ITEMS"])("handler używa kanonicznego params.id dla %s", async (url) => {
    const h = harness()
    h.req.originalUrl = url
    h.raw.mockImplementation(async (_sql, bindings) => ({ rows: [{ ...h.row, existing_quantity: bindings[0] === h.req.params.id ? 1 : 0 }] }))
    await h.run()
    expect(h.res.status).toHaveBeenCalledWith(400)
    expect(nativePost).not.toHaveBeenCalled()
  })

  it("finish przed powrotem handlera nie zwalnia blokady przed zapisem", async () => {
    const h = harness()
    jest.mocked(nativePost).mockImplementation(async () => {
      h.res.writableEnded = true
      h.res.emit("finish")
      expect(h.isLocked()).toBe(true)
    })
    await h.run()
    expect(h.isLocked()).toBe(false)
    expect(h.releaseConnection).toHaveBeenCalledTimes(1)
  })

  it("zwykły produkt przechodzi przez handler raz bez puli blokad", async () => {
    const h = harness()
    h.raw.mockResolvedValue({ rows: [{ ...h.row, product_metadata: null as never }] })
    jest.mocked(nativePost).mockResolvedValue(undefined)
    await h.run()
    expect(nativePost).toHaveBeenCalledTimes(1)
    expect(ModulesSdkUtils.createPgConnection).not.toHaveBeenCalled()
  })
})
