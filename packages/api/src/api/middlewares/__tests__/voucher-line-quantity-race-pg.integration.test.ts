/**
 * v1.17.0 Story 6.3 (AC4, AD-67, DW-15-330 p.2) — wyścig dwóch dodań vouchera
 * na REALNYM Postgresie, przez REALNY strażnik i REALNĄ blokadę doradczą.
 *
 * Dwa równoległe `POST /store/carts/:id/line-items {quantity:1}` dla tego
 * samego wariantu voucherowego. „Trasa" (next) scala linię jak Medusa
 * (quantity rośnie) z opóźnieniem — dokładnie okno TOCTOU między odczytem
 * `existing_quantity` w strażniku a zapisem linii. Kontrola ujemna: mutant
 * bez blokady (`acquireCartLineLock` zwraca null) daje scaloną linię
 * quantity=2 i ten test CZERWIENIEJE.
 *
 * Uruchomienie (WYŁĄCZNIE baza `*_test` stacka gp-test, port 55432):
 *   DATABASE_URL=postgres://postgres@localhost:55432/gp_mercur_pg_test \
 *     pnpm run test:integration:voucher-line-quantity-race-pg
 * Fixture żyje we własnym schemacie (`search_path`) i jest kasowany w afterAll.
 */
import { EventEmitter } from "node:events"

import { afterAll, beforeAll, beforeEach, describe, expect, it, jest } from "@jest/globals"
import knexFactory, { type Knex } from "knex"

jest.mock("@medusajs/framework/utils", () => {
  const actual = jest.requireActual<any>("@medusajs/framework/utils")
  return { ...actual, ModulesSdkUtils: { ...actual.ModulesSdkUtils } }
})
const { ModulesSdkUtils } = require("@medusajs/framework/utils") as typeof import("@medusajs/framework/utils")
const { closeCartLineLockPool, runVoucherLineQuantityGuardedHandler } = require("../voucher-line-quantity-guard") as typeof import("../voucher-line-quantity-guard")
import { VOUCHER_LINE_QUANTITY_CART_REASON } from "../../../lib/payment/voucher-line-quantity"

const DATABASE_URL = process.env.DATABASE_URL
const runOrSkip = DATABASE_URL ? describe : describe.skip
const SCHEMA = "story63_voucher_race_fixture"
const CART = "cart_01STORY63RACE"
const VARIANT = "variant_01STORY63VOUCHER"

type Outcome = { status?: number; body?: Record<string, unknown>; passed: boolean }

type Lifecycle = {
  onHandler?: (res: EventEmitter & { destroyed: boolean }) => void | Promise<void>
  beforeRead?: (res: EventEmitter & { destroyed: boolean }, count: number) => void
  noFinish?: boolean
}

async function addLine(db: Knex, handlerDelayMs: number, cart: string = CART, lifecycle: Lifecycle = {}): Promise<Outcome> {
  const outcome: Outcome = { passed: false }
  const res = Object.assign(new EventEmitter(), {
    destroyed: false,
    status(code: number) { outcome.status = code; return res },
    json(payload: Record<string, unknown>) { outcome.body = payload; return res },
  })
  let reads = 0
  const scopedDb = new Proxy(db, {
    get(target, prop) {
      if (prop === "raw") return async (sql: string, bindings: Knex.RawBinding[]) => {
        lifecycle.beforeRead?.(res, ++reads)
        return target.raw(sql, bindings)
      }
      return Reflect.get(target, prop)
    },
  })
  const req = {
    originalUrl: `/store/carts/${cart}/line-items`, path: "/",
    params: { id: cart },
    body: { variant_id: VARIANT, quantity: 1 }, scope: { resolve: () => scopedDb },
  }
  await runVoucherLineQuantityGuardedHandler(req as never, res as never, async () => {
    outcome.passed = true
    await lifecycle.onHandler?.(res)
    await new Promise((resolve) => setTimeout(resolve, handlerDelayMs))
    const updated = await db("cart_line_item")
      .where({ cart_id: cart, variant_id: VARIANT }).whereNull("deleted_at").increment("quantity", 1)
    if (updated === 0) {
      await db("cart_line_item").insert({ id: `cali_${Date.now()}_${Math.random()}`, cart_id: cart, variant_id: VARIANT, quantity: 1 })
    }
    if (!lifecycle.noFinish) res.emit("finish")
  })
  return outcome
}

runOrSkip("Story 6.3 AC4 — wyścig dwóch dodań vouchera nie przekracza krotności (realny PG)", () => {
  let db: Knex
  const pools: Knex[] = []

  beforeAll(async () => {
    const create = ModulesSdkUtils.createPgConnection
    jest.spyOn(ModulesSdkUtils, "createPgConnection").mockImplementation((...args) => {
      const pool = create(...args)
      pools.push(pool as unknown as Knex)
      return pool
    })
    if (!/_test(\?|$)/.test(String(DATABASE_URL).split("/").pop() ?? "")) {
      throw new Error("[story-6.3] DATABASE_URL musi wskazywać bazę *_test")
    }
    db = knexFactory({ client: "pg", connection: DATABASE_URL as string, searchPath: [SCHEMA], pool: { min: 0, max: 6 } })
    await db.raw(`
      CREATE SCHEMA IF NOT EXISTS ${SCHEMA};
      CREATE TABLE IF NOT EXISTS ${SCHEMA}.product (id text PRIMARY KEY, metadata jsonb NULL);
      CREATE TABLE IF NOT EXISTS ${SCHEMA}.product_variant (
        id text PRIMARY KEY, product_id text NOT NULL, deleted_at timestamptz NULL);
      CREATE TABLE IF NOT EXISTS ${SCHEMA}.cart_line_item (
        id text PRIMARY KEY, cart_id text NOT NULL, variant_id text NULL, product_id text NULL,
        quantity integer NOT NULL, metadata jsonb NULL, deleted_at timestamptz NULL);
    `)
  })

  afterAll(async () => {
    // Cleanup only connections owned by this profile, including the pre-fix leak.
    try {
      for (const pool of pools) {
        for (const entry of [...((pool.client as any).pool?.used ?? [])]) {
          try {
            await entry.resource.query("SELECT pg_advisory_unlock_all()")
          } finally {
            await pool.client.releaseConnection(entry.resource)
          }
        }
      }
      await db.raw(`DROP SCHEMA IF EXISTS ${SCHEMA} CASCADE`)
    } finally {
      try { await closeCartLineLockPool(db) }
      finally {
        try { await db.destroy() }
        finally { jest.restoreAllMocks() }
      }
    }
  })

  beforeEach(async () => {
    await db.raw(`TRUNCATE cart_line_item, product_variant, product`)
    await db("product").insert({ id: "prod_v", metadata: { gp: { entitlement_profile: { profile_id: "prof_1" } } } })
    await db("product_variant").insert({ id: VARIANT, product_id: "prod_v" })
  })

  it("KU-67.3 (wyścig): dwa równoległe dodania {quantity:1} ⇒ jedno przechodzi, drugie 400; krotność linii ≤ 1", async () => {
    const [a, b] = await Promise.all([addLine(db, 200), addLine(db, 200)])
    const passed = [a, b].filter((o) => o.passed)
    const rejected = [a, b].filter((o) => !o.passed)
    expect(passed).toHaveLength(1)
    expect(rejected).toHaveLength(1)
    expect(rejected[0].status).toBe(400)
    expect(rejected[0].body?.reason).toBe(VOUCHER_LINE_QUANTITY_CART_REASON)
    const rows = await db("cart_line_item").where({ cart_id: CART, variant_id: VARIANT }).whereNull("deleted_at")
    expect(rows.reduce((sum, row) => sum + Number(row.quantity), 0)).toBe(1)
  })

  it("blokada jest zwalniana po końcu odpowiedzi: kolejne dodanie po zapisie czyta krotność 1 ⇒ 400 (bez 409 busy)", async () => {
    const first = await addLine(db, 10)
    expect(first.passed).toBe(true)
    const second = await addLine(db, 10)
    expect(second.passed).toBe(false)
    expect(second.status).toBe(400)
  })

  async function lockCount(cart: string): Promise<number> {
    const result = await db.raw(`SELECT count(*)::int AS n FROM pg_locks
      WHERE locktype = 'advisory' AND granted AND objsubid = 1
        AND database = (SELECT oid FROM pg_database WHERE datname = current_database())
        AND classid::bigint = ((hashtextextended(?, 0) >> 32) & 4294967295)
        AND objid::bigint = (hashtextextended(?, 0) & 4294967295)`,
    [`gp:voucher-line-quantity:${cart}`, `gp:voucher-line-quantity:${cart}`])
    return result.rows[0].n
  }

  it("F-1: close podczas zapisu nie zwalnia pg_locks; drugie dodanie czeka i odmawia, SUM=1", async () => {
    let started!: () => void
    const entered = new Promise<void>((resolve) => { started = resolve })
    let write!: () => void
    const writeGate = new Promise<void>((resolve) => { write = resolve })
    const first = addLine(db, 0, CART, {
      noFinish: true,
      onHandler: async (res) => { res.destroyed = true; res.emit("close"); started(); await writeGate },
    })
    let held = 0
    let second!: Promise<Outcome>
    try {
      await Promise.race([entered, first.then(() => { throw new Error("handler_not_entered") })])
      held = await lockCount(CART)
      second = addLine(db, 10)
    } finally {
      write()
    }
    const [a, b] = await Promise.all([first, second])
    expect(held).toBe(1)
    expect(a.passed).toBe(true)
    expect(b.status).toBe(400)
    expect((await db("cart_line_item").where({ cart_id: CART }).sum("quantity as n"))[0].n).toBe("1")
    expect(await lockCount(CART)).toBe(0)
  })

  it("F-2: close po acquire przed ponownym odczytem bez finish nie zostawia blokady ani zajętego połączenia", async () => {
    const cart = `${CART}_EARLY_CLOSE`
    const first = await addLine(db, 10, cart, {
      noFinish: true,
      beforeRead: (res, count) => { if (count === 2) { res.destroyed = true; res.emit("close") } },
    })
    expect(first.passed).toBe(true)
    expect(await lockCount(cart)).toBe(0)
    expect(pools.reduce((n, pool) => n + ((pool.client as any).pool?.numUsed() ?? 0), 0)).toBe(0)
    const second = await addLine(db, 10, cart)
    expect(second.status).toBe(400)
  })

  it("po close i błędzie handlera pg_locks oraz połączenie wracają, następne dodanie przechodzi", async () => {
    const cart = `${CART}_ERROR`
    const failure = new Error("write_failed")
    await expect(addLine(db, 0, cart, {
      noFinish: true,
      onHandler: (res) => { res.destroyed = true; res.emit("close"); throw failure },
    })).rejects.toBe(failure)
    expect(await lockCount(cart)).toBe(0)
    expect(pools.reduce((n, pool) => n + ((pool.client as any).pool?.numUsed() ?? 0), 0)).toBe(0)
    expect((await addLine(db, 0, cart)).passed).toBe(true)
  })
  it("runda fix 2: blokady NIE zajmują puli głównej — 6 równoległych dodań (różne koszyki) przy puli głównej max 2 kończy się bez wyczerpania", async () => {
    // Pula główna celowo mniejsza niż liczba równoległych żądań; „trasa" po
    // `next()` potrzebuje połączenia z puli głównej jak workflow Medusy.
    // Mutant „blokada na połączeniu z puli głównej” trzyma oba połączenia,
    // trasy czekają na pulę do `acquireConnectionTimeout` i test czerwienieje.
    const small = knexFactory({
      client: "pg",
      connection: DATABASE_URL as string,
      searchPath: [SCHEMA],
      pool: { min: 0, max: 2 },
      acquireConnectionTimeout: 3_000,
    })
    try {
      const carts = Array.from({ length: 6 }, (_, i) => `cart_01STORY63POOL${i}`)
      const outcomes = await Promise.all(carts.map((cart) => addLine(small, 150, cart)))
      expect(outcomes.every((o) => o.passed)).toBe(true)
      for (const cart of carts) {
        const rows = await db("cart_line_item").where({ cart_id: cart, variant_id: VARIANT }).whereNull("deleted_at")
        expect(rows.reduce((sum, row) => sum + Number(row.quantity), 0)).toBe(1)
      }
    } finally {
      await closeCartLineLockPool(small)
      await small.destroy()
    }
  }, 30_000)
})
