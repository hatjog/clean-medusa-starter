import { EventEmitter } from "node:events"
import { dirname, join, resolve } from "node:path"
import { afterEach, describe, expect, it, jest } from "@jest/globals"
import type { MiddlewareFunction, RouteDescriptor, RouteHandler } from "@medusajs/framework/http"

jest.mock("@medusajs/medusa/api/store/carts/[id]/line-items/route", () => ({ POST: jest.fn() }))
jest.mock("@medusajs/framework/utils", () => {
  const actual = jest.requireActual<any>("@medusajs/framework/utils")
  return { ...actual, ModulesSdkUtils: { ...actual.ModulesSdkUtils, createPgConnection: jest.fn() } }
})

const { ModulesSdkUtils } = require("@medusajs/framework/utils") as typeof import("@medusajs/framework/utils")
const { POST: nativePost } = require("@medusajs/medusa/api/store/carts/[id]/line-items/route") as typeof import("@medusajs/medusa/api/store/carts/[id]/line-items/route")
const httpDir = dirname(require.resolve("@medusajs/framework/http"))
const { RoutesLoader } = require(join(httpDir, "routes-loader.js")) as { RoutesLoader: new () => {
  reloadRouteFile(path: string, root: string): Promise<unknown>
  getRoutes(): RouteDescriptor[]
} }
const { wrapHandler } = require(join(httpDir, "utils/wrap-handler.js")) as {
  wrapHandler: (handler: RouteHandler | MiddlewareFunction) => MiddlewareFunction
}
const express = require("express")

const MATCHER = "/store/carts/:id/line-items"
const nativePath = require.resolve("@medusajs/medusa/api/store/carts/[id]/line-items/route")
const nativeApi = resolve(dirname(nativePath), "../../../..")
const localApi = resolve(__dirname, "../..")
const localPath = join(localApi, "store/carts/[id]/line-items/route.ts")
const { storeCartRoutesMiddlewares } = require(join(nativeApi, "store/carts/middlewares.js"))

function deferred() {
  let resolve!: () => void
  const promise = new Promise<void>((done) => { resolve = done })
  return { promise, resolve }
}

async function harness(body: Record<string, unknown> = { variant_id: "var_1", quantity: 1 }) {
  const loader = new RoutesLoader()
  await loader.reloadRouteFile(nativePath, nativeApi)
  await loader.reloadRouteFile(localPath, localApi)
  const routes = loader.getRoutes().filter((route) => route.matcher === MATCHER && route.method === "POST")
  expect(routes).toHaveLength(1)
  const route = routes[0]
  expect(route.absolutePath).toBe(localPath)
  expect(route.handler).not.toBe(nativePost)

  let locked = false
  let released = 0
  const connection = { query: async (sql: string) => {
    if (sql.includes("pg_try_advisory_lock")) { locked = true; return { rows: [{ locked: true }] } }
    if (sql.includes("pg_advisory_unlock")) locked = false
    return { rows: [] }
  } }
  jest.mocked(ModulesSdkUtils.createPgConnection).mockReturnValue({ client: {
    acquireConnection: async () => connection,
    releaseConnection: async () => { released++ },
  } } as never)
  const raw = jest.fn(async () => ({ rows: [{
    product_metadata: { gp: { entitlement_profile: { profile_id: "p1" } } }, existing_quantity: 0,
  }] }))
  const db = { raw, client: { config: { connection: "postgres://localhost/gp_mercur_pg_test" } } }
  const req = {
    method: "POST", url: "/store/carts/cart_1/line-items?fields=id,items.quantity",
    originalUrl: "/store/carts/cart_1/line-items?fields=id,items.quantity",
    query: { fields: "id,items.quantity" }, body,
    scope: { resolve: () => db },
  }
  const response: { status?: number; body?: unknown } = {}
  const res = Object.assign(new EventEmitter(), { destroyed: false,
    status(code: number) { response.status = code; return res },
    json(payload: unknown) { response.body = payload; return res },
  })
  const router = express.Router()
  const nativeMiddlewares = storeCartRoutesMiddlewares.find((entry: { matcher: string; method: string[] }) =>
    entry.matcher === MATCHER && entry.method.includes("POST"))
  expect(nativeMiddlewares).toBeDefined()
  const run = () => new Promise<void>((done, reject) => {
    // Same native body/query middleware and promise error wrapper as ApiLoader;
    // Router.handle runs the request in memory, without opening a socket.
    router.post(MATCHER, ...nativeMiddlewares.middlewares.map(wrapHandler),
      (request: never, response: never, next: (error?: unknown) => void) => {
        void Promise.resolve(wrapHandler(route.handler)(request, response, next)).then(done, reject)
      })
    router.handle(req, res, (error?: unknown) => {
      if (error) reject(error)
      else reject(new Error("line-items route was not handled"))
    })
  })
  return { run, req, res, raw, response, isLocked: () => locked, released: () => released }
}

afterEach(() => {
  jest.mocked(nativePost).mockReset()
  jest.mocked(ModulesSdkUtils.createPgConnection).mockReset()
})

describe("voucher line route — real Medusa loader and native validation", () => {
  it("loads the local POST over core and preserves validated body, params and selected fields", async () => {
    const h = await harness()
    let observed: unknown
    jest.mocked(nativePost).mockImplementation(async (req, res) => {
      observed = { body: req.validatedBody, cart: req.params.id, fields: req.queryConfig.fields }
      res.status(200).json({ cart: { id: req.params.id, items: [{ quantity: req.validatedBody.quantity }] } } as never)
    })
    await h.run()
    expect(observed).toEqual({ body: { variant_id: "var_1", quantity: 1 }, cart: "cart_1", fields: ["id", "items.quantity"] })
    expect(h.response).toEqual({ status: 200, body: { cart: { id: "cart_1", items: [{ quantity: 1 }] } } })
    expect(h.isLocked()).toBe(false)
    expect(h.released()).toBe(1)
  })

  it("rejects an invalid native body before accessing the lock or handler", async () => {
    const h = await harness({ variant_id: "var_1", quantity: 0 })
    await expect(h.run()).rejects.toMatchObject({ type: "invalid_data" })
    expect(h.raw).not.toHaveBeenCalled()
    expect(ModulesSdkUtils.createPgConnection).not.toHaveBeenCalled()
    expect(nativePost).not.toHaveBeenCalled()
    expect(h.released()).toBe(0)
  })

  it("keeps the loaded handler locked after response close until its write settles", async () => {
    const h = await harness()
    const entered = deferred()
    const write = deferred()
    jest.mocked(nativePost).mockImplementation(async () => { entered.resolve(); await write.promise })
    const running = h.run()
    await Promise.race([entered.promise, running.then(() => { throw new Error("handler_not_entered") })])
    h.res.destroyed = true
    h.res.emit("close")
    const heldDuringWrite = h.isLocked()
    const releasedDuringWrite = h.released()
    write.resolve()
    await running
    expect(heldDuringWrite).toBe(true)
    expect(releasedDuringWrite).toBe(0)
    expect(h.isLocked()).toBe(false)
    expect(h.released()).toBe(1)
  })
})
