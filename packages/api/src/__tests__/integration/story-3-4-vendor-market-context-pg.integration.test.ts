/**
 * v1.17.0 Story 3.4 (AC1, AC4) — class `vendor` carrier on REAL PostgreSQL
 * with the RLS pool hook INSTALLED (profile `test:integration:story-3-4-vendor-market-context-pg`,
 * database `*_test` only).
 *
 *  - AC1: a `/vendor/*` request of a seller (`x-seller-id`) runs the rest of
 *    the chain on a connection with `current_user = medusa_store` and
 *    `app.gp_market_id` = the seller's market; a seller without a market is
 *    refused with `GP_VENDOR_MARKET_CONTEXT_REQUIRED` and NO query runs
 *    besides the named one-shot seller lookup (ADR-241).
 *  - AC4 (mutant): the carrier removed from the chain — the first upstream
 *    read (Mercur `ensureSellerMiddleware` stand-in) is denied at acquire
 *    (`missing_market_context`), and the GP guard refuses the handler.
 *
 * Without `DATABASE_URL` on a `*_test` database the suite is SKIPPED — never a false PASS.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "@jest/globals"
import knexFactory, { type Knex } from "knex"

import { installRlsPoolHook, RlsMarketContextRequiredError } from "../../lib/rls-pool-hook"
import {
  VENDOR_MARKET_CONTEXT_REQUIRED,
  vendorMarketContextMiddleware,
  vendorMarketGuardMiddleware,
} from "../../api/middlewares/vendor"

const DATABASE_URL = process.env.DATABASE_URL ?? ""
const isTestDb = /\/[A-Za-z0-9_]*_test(\?|$)/.test(DATABASE_URL)
const maybe = DATABASE_URL && isTestDb ? describe : describe.skip

type Res = { statusCode: number; body: unknown; status(c: number): Res; json(b: unknown): Res }
function makeRes(): Res {
  const res: Res = {
    statusCode: 200,
    body: undefined,
    status(c) { res.statusCode = c; return res },
    json(b) { res.body = b; return res },
  }
  return res
}

maybe("Story 3.4 — /vendor/* kontekst rynku przed acquire pod hookiem RLS (PG)", () => {
  const RUN = `s34_${Date.now().toString(36)}`
  const SELLER_WITH_MARKET = `${RUN}_sel_bb`
  const SELLER_OTHER_MARKET = `${RUN}_sel_tmb`
  const SELLER_WITHOUT_MARKET = `${RUN}_sel_none`
  const MARKET = "bonbeauty"
  let knex: Knex
  let admin: Knex
  let acquisitions = 0
  const logs: string[] = []
  const logger = {
    info: (m: string) => logs.push(`info ${m}`),
    warn: (m: string) => logs.push(`warn ${m}`),
    error: (m: string, meta?: unknown) => logs.push(`error ${m} ${meta ? JSON.stringify(meta) : ""}`),
  }
  const denials = () => logs.filter((l) => l.includes("RLS pool hook acquire denied"))
  const ORIGINAL_INSTANCE = process.env.GP_INSTANCE_ID

  function makeReq(sellerId: string | null) {
    const headers: Record<string, string> = sellerId ? { "x-seller-id": sellerId } : {}
    return {
      auth_context: { actor_id: `${RUN}_member`, actor_type: "member" },
      method: "GET",
      originalUrl: "/vendor/products",
      get: (h: string) => headers[h.toLowerCase()],
      scope: { resolve: (k: string) => (k === "logger" ? logger : knex) },
    } as never
  }

  /** Mercur `ensureSellerMiddleware` stand-in + handler: reads the connection identity. */
  async function upstreamRead(): Promise<{ who: string; market: string | null }> {
    const r = await knex.raw<{ rows: Array<{ who: string; market: string | null }> }>(
      "SELECT current_user AS who, nullif(current_setting('app.gp_market_id', true), '') AS market"
    )
    return r.rows[0]
  }

  beforeAll(async () => {
    process.env.GP_INSTANCE_ID = "gp-test"
    admin = knexFactory({ client: "pg", connection: DATABASE_URL, pool: { min: 0, max: 1 } })
    await admin.raw(
      `INSERT INTO seller (id, name, metadata) VALUES (?, ?, ?::jsonb), (?, ?, ?::jsonb), (?, ?, NULL)`,
      [SELLER_WITH_MARKET, RUN, JSON.stringify({ gp: { market_id: MARKET } }),
        SELLER_OTHER_MARKET, RUN, JSON.stringify({ gp: { market_id: "testmarketb" } }), SELLER_WITHOUT_MARKET, RUN]
    )
    knex = knexFactory({ client: "pg", connection: DATABASE_URL, pool: { min: 0, max: 3 }, acquireConnectionTimeout: 5_000 })
    installRlsPoolHook(knex as never, logger)
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const client = knex.client as any
    const hooked = client.acquireConnection.bind(client)
    client.acquireConnection = async () => {
      acquisitions += 1
      return hooked()
    }
  })

  beforeEach(() => { logs.length = 0 })

  afterAll(async () => {
    process.env.GP_INSTANCE_ID = ORIGINAL_INSTANCE
    await admin?.raw("DELETE FROM seller WHERE id LIKE ?", [`${RUN}%`])
    await knex?.destroy()
    await admin?.destroy()
  })

  it.each([[SELLER_WITH_MARKET, MARKET], [SELLER_OTHER_MARKET, "testmarketb"]])("AC1: seller %s — połączenie trasy ma current_user=medusa_store i app.gp_market_id=%s", async (seller, market) => {
    let seen: { who: string; market: string | null } | null = null
    const res = makeRes()
    await new Promise<void>((resolve, reject) => {
      void vendorMarketContextMiddleware(makeReq(seller), res as never, (() => {
        upstreamRead().then((row) => { seen = row; resolve() }, reject)
      }) as never).catch(reject)
    })
    expect(seen).toEqual({ who: "medusa_store", market })
    expect(denials()).toEqual([])
  })

  it("AC1: seller bez rynku — 409 z kodem klasy, zero zapytań poza nazwanym odczytem sprzedawcy", async () => {
    const before = acquisitions
    const res = makeRes()
    let continued = false
    await vendorMarketContextMiddleware(makeReq(SELLER_WITHOUT_MARKET), res as never, (() => { continued = true }) as never)
    expect(continued).toBe(false)
    expect(res.statusCode).toBe(409)
    expect(res.body).toMatchObject({ code: VENDOR_MARKET_CONTEXT_REQUIRED })
    expect(acquisitions - before).toBe(1) // only the named one-shot seller lookup
    expect(denials()).toEqual([])
  })

  it("AC4: rzeczywisty nośnik pozwala na acquire; po jego pominięciu hook odmawia niezależnie od innych testów", async () => {
    const scoped = await new Promise<{ who: string; market: string | null }>((resolve, reject) => {
      void vendorMarketContextMiddleware(makeReq(SELLER_WITH_MARKET), makeRes() as never, (() => {
        upstreamRead().then(resolve, reject)
      }) as never).catch(reject)
    })
    expect(scoped).toEqual({ who: "medusa_store", market: MARKET })
    expect(denials()).toEqual([])
    await expect(upstreamRead()).rejects.toBeInstanceOf(RlsMarketContextRequiredError)
    expect(denials().length).toBe(1)
    const res = makeRes()
    let handler = false
    vendorMarketGuardMiddleware(makeReq(SELLER_WITH_MARKET), res as never, (() => { handler = true }) as never)
    expect(handler).toBe(false)
    expect(res.statusCode).toBe(409)
    expect(res.body).toMatchObject({ code: VENDOR_MARKET_CONTEXT_REQUIRED })
  })
})
