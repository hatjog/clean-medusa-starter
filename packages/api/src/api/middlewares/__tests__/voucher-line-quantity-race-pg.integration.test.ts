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
 *   DATABASE_URL=postgres://postgres@localhost:55432/gp_mercur_test \
 *     pnpm run test:integration:voucher-line-quantity-race-pg
 * Fixture żyje we własnym schemacie (`search_path`) i jest kasowany w afterAll.
 */
import { EventEmitter } from "node:events"

import { afterAll, beforeAll, beforeEach, describe, expect, it } from "@jest/globals"
import knexFactory, { type Knex } from "knex"

import { closeCartLineLockPool, voucherLineQuantityGuardMiddleware } from "../voucher-line-quantity-guard"
import { VOUCHER_LINE_QUANTITY_CART_REASON } from "../../../lib/payment/voucher-line-quantity"

const DATABASE_URL = process.env.DATABASE_URL
const runOrSkip = DATABASE_URL ? describe : describe.skip
const SCHEMA = "story63_voucher_race_fixture"
const CART = "cart_01STORY63RACE"
const VARIANT = "variant_01STORY63VOUCHER"

type Outcome = { status?: number; body?: Record<string, unknown>; passed: boolean }

function addLine(db: Knex, handlerDelayMs: number, cart: string = CART): Promise<Outcome> {
  return new Promise((resolve, reject) => {
    const outcome: Outcome = { passed: false }
    const res = Object.assign(new EventEmitter(), {
      status(code: number) {
        outcome.status = code
        return res
      },
      json(payload: Record<string, unknown>) {
        outcome.body = payload
        resolve(outcome)
        return res
      },
    })
    const req = {
      originalUrl: `/store/carts/${cart}/line-items`,
      path: "/",
      body: { variant_id: VARIANT, quantity: 1 },
      scope: { resolve: () => db },
    }
    voucherLineQuantityGuardMiddleware(req as never, res as never, () => {
      outcome.passed = true
      // „Trasa" Medusy: scalenie z linią istniejącą (quantity rośnie) po opóźnieniu.
      setTimeout(async () => {
        try {
          const updated = await db("cart_line_item")
            .where({ cart_id: cart, variant_id: VARIANT })
            .whereNull("deleted_at")
            .increment("quantity", 1)
          if (updated === 0) {
            await db("cart_line_item").insert({ id: `cali_${Date.now()}_${Math.random()}`, cart_id: cart, variant_id: VARIANT, quantity: 1 })
          }
          res.emit("finish")
          resolve(outcome)
        } catch (err) {
          reject(err)
        }
      }, handlerDelayMs)
    }).catch(reject)
  })
}

runOrSkip("Story 6.3 AC4 — wyścig dwóch dodań vouchera nie przekracza krotności (realny PG)", () => {
  let db: Knex

  beforeAll(async () => {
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
    await db.raw(`DROP SCHEMA IF EXISTS ${SCHEMA} CASCADE`)
    await closeCartLineLockPool(db)
    await db.destroy()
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
