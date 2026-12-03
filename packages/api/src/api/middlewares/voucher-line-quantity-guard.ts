/**
 * Story 3.3 AC2 — runda fix 2 (ADR-242 §Decyzja p.5, AR-03).
 *
 * Punkt egzekwowania krotności linii voucherowej PRZED płatnością: trasy
 * `POST /store/carts/:id/line-items` oraz `POST /store/carts/:id/line-items/:line_id`.
 * Linia voucherowa (kryterium wystawcy: marker w metadanych linii ALBO
 * `product.metadata.gp.entitlement_profile`) może mieć wyłącznie quantity=1.
 * Inna krotność ⇒ 400 z maszynowym `reason` = `voucher_line_quantity_unsupported`.
 *
 * Dodanie wariantu, który już leży w koszyku, scala się w Medusie w tę samą
 * linię (quantity rośnie) — dlatego krotność wynikowa = istniejąca + żądana.
 * `quantity=0` na trasie aktualizacji to usunięcie linii — dozwolone.
 * Produkt nie-voucherowy przechodzi bez zmian.
 *
 * v1.17.0 Story 6.3 (AD-67, DW-15-330, KU-67.3):
 *  - `POST /store/carts` z `items[]` (natywna trasa Medusy tworzy koszyk RAZEM
 *    z liniami) przechodzi przez {@link voucherCartCreateQuantityGuardMiddleware}:
 *    suma `quantity` per wariant voucherowy w `items[]` musi wynosić 1;
 *  - wyścig dwóch równoległych `POST line-items` (TOCTOU między odczytem
 *    `existing_quantity` a zapisem linii) zamyka sesyjna blokada doradcza PG
 *    per koszyk, trzymana od odczytu do zakończenia handlera (try/finally)
 *    na połączeniu z OSOBNEJ małej puli blokad (nie z puli `PG_CONNECTION`).
 *    Drugie dodanie czyta krotność dopiero po zapisie pierwszego.
 *  - reguła „per wariant" (SUM po `variant_id`) zostaje bez zmian — DW-15-330
 *    p.3 (R-15, per linia vs per wariant) czeka na decyzję PO.
 */
import type { MedusaNextFunction, MedusaRequest, MedusaResponse } from "@medusajs/framework/http"
import { ContainerRegistrationKeys, ModulesSdkUtils } from "@medusajs/framework/utils"
import type { Knex } from "knex"

import {
  isSupportedVoucherLineQuantity,
  isVoucherLine,
  VOUCHER_LINE_QUANTITY_CART_REASON,
} from "../../lib/payment/voucher-line-quantity"

type Meta = Record<string, unknown> | null

function readBody(req: MedusaRequest<unknown, object>): Record<string, unknown> {
  const body = (req as unknown as { body?: unknown }).body
  return body && typeof body === "object" && !Array.isArray(body)
    ? (body as Record<string, unknown>)
    : {}
}

// jsonb z node-pg przychodzi jako obiekt; inna postać nie niesie markera.
function parseJson(value: unknown): Meta {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null
}

function pathSegments(req: MedusaRequest<unknown, object>): string[] {
  const raw = (req as unknown as { originalUrl?: string; url?: string; path?: string })
  const p = raw.originalUrl ?? raw.url ?? raw.path ?? ""
  return p.split("?")[0].split("/").filter(Boolean)
}

export function rejectVoucherLineQuantity(res: MedusaResponse, quantity: unknown): void {
  res.status(400).json({
    type: "invalid_data",
    reason: VOUCHER_LINE_QUANTITY_CART_REASON,
    message:
      `Voucher line items support quantity=1 only (requested ${String(quantity)}). ` +
      "Add another voucher as a separate purchase.",
  })
}

/** Kod odmowy, gdy blokada koszyka nie zwolniła się w czasie — jawny, nie cichy przepust. */
export const CART_LINE_MUTATION_BUSY_REASON = "cart_line_mutation_in_flight" as const
const CART_LOCK_WAIT_MS = 5_000
const CART_LOCK_POLL_MS = 25

type PgConnectionLike = {
  query: (sql: string, params?: unknown[]) => Promise<{ rows?: Array<Record<string, unknown>> }>
}
type KnexClientLike = {
  config?: { client?: unknown; connection?: unknown }
}

export type CartLineLock = { release: () => Promise<void> }

function cartLockKey(cartId: string): string {
  return `gp:voucher-line-quantity:${cartId}`
}

/**
 * Runda fix 2 (checkpoint PO): blokada NIE bierze połączenia z puli głównej
 * `PG_CONNECTION`. Trzymanie sesyjnej blokady przez czas workflow Medusy na
 * połączeniu z puli głównej (domyślnie max 10) pozwalało N≥max równoległym
 * dodaniom (różne koszyki) zająć całą pulę, a workflow `addToCart` sam potrzebuje
 * połączeń — zakleszczenie do timeoutu puli. Teraz blokady żyją na OSOBNEJ małej
 * puli (limit `GP_CART_LINE_LOCK_POOL_MAX`, domyślnie 4) z tą samą konfiguracją
 * połączenia; pełna pula blokad ⇒ oczekiwanie ograniczone `waitMs`, potem jawne
 * 409 `cart_line_mutation_in_flight` — pula główna zostaje wolna dla workflow.
 */
export const CART_LINE_LOCK_POOL_MAX_DEFAULT = 4

function lockPoolMax(): number {
  const raw = Number(process.env.GP_CART_LINE_LOCK_POOL_MAX)
  return Number.isInteger(raw) && raw >= 1 && raw <= 16 ? raw : CART_LINE_LOCK_POOL_MAX_DEFAULT
}

const lockPools = new WeakMap<object, Knex>()

// Medusa podaje `{ connectionString }`; knex z łańcuchem URL parsuje go do pól.
function connectionUrlFromFields(cfg: Record<string, unknown>): string | null {
  const { user, password, host, port, database } = cfg
  if (typeof host !== "string" || typeof database !== "string") {
    return null
  }
  const auth = typeof user === "string"
    ? `${encodeURIComponent(user)}${typeof password === "string" ? `:${encodeURIComponent(password)}` : ""}@`
    : ""
  return `postgres://${auth}${host}${port !== undefined && port !== null ? `:${String(port)}` : ""}/${encodeURIComponent(database)}`
}

function lockPoolFor(db: Knex): Knex | null {
  const client = (db as unknown as { client?: KnexClientLike }).client
  const connection = client?.config?.connection
  if (!client || connection === undefined || connection === null) {
    return null
  }
  let pool = lockPools.get(client)
  if (!pool) {
    const cfg = typeof connection === "string" ? { connectionString: connection } : (connection as Record<string, unknown>)
    const clientUrl = typeof cfg.connectionString === "string" ? cfg.connectionString : connectionUrlFromFields(cfg)
    if (!clientUrl) {
      return null
    }
    pool = ModulesSdkUtils.createPgConnection({
      clientUrl,
      driverOptions: { ssl: cfg.ssl ?? false },
      pool: { min: 0, max: lockPoolMax() },
    }) as unknown as Knex
    lockPools.set(client, pool)
  }
  return pool
}

/** Zamyka pule blokad (testy, zamknięcie procesu). */
export async function closeCartLineLockPool(db: Knex): Promise<void> {
  const client = (db as unknown as { client?: object }).client
  const pool = client ? lockPools.get(client) : undefined
  if (pool) {
    lockPools.delete(client as object)
    await pool.destroy()
  }
}

/**
 * Sesyjna blokada doradcza PG per koszyk na połączeniu z OSOBNEJ puli blokad.
 * `null` = uchwyt bez konfiguracji połączenia (atrapa w teście jednostkowym) —
 * wtedy strażnik działa jak przed 6.3, a wyścig mierzy test PG. `"busy"` =
 * blokada (albo wolne połączenie puli blokad) nie pojawiła się w czasie.
 */
export async function acquireCartLineLock(
  db: Knex,
  cartId: string,
  options: { waitMs?: number; pollMs?: number } = {}
): Promise<CartLineLock | "busy" | null> {
  const pool = lockPoolFor(db)
  if (!pool) {
    return null
  }
  const deadline = Date.now() + (options.waitMs ?? CART_LOCK_WAIT_MS)
  const lockClient = pool.client as unknown as {
    acquireConnection: () => Promise<PgConnectionLike>
    releaseConnection: (conn: PgConnectionLike) => Promise<unknown>
  }
  // Pełna pula blokad ⇒ czekamy najwyżej do terminu, potem jawne busy. Połączenie
  // przydzielone PO terminie wraca do puli blokad (bez wycieku).
  const pending = lockClient.acquireConnection()
  let timer: NodeJS.Timeout | undefined
  const timedOut = Symbol("timeout")
  const first = await Promise.race([
    pending,
    new Promise<typeof timedOut>((resolve) => {
      timer = setTimeout(() => resolve(timedOut), Math.max(0, deadline - Date.now()))
    }),
  ]).finally(() => clearTimeout(timer))
  if (first === timedOut) {
    pending.then((late) => lockClient.releaseConnection(late)).catch(() => undefined)
    return "busy"
  }
  const conn = first as PgConnectionLike
  const key = cartLockKey(cartId)
  try {
    for (;;) {
      const r = await conn.query("SELECT pg_try_advisory_lock(hashtextextended($1, 0)) AS locked", [key])
      if (r.rows?.[0]?.locked === true) break
      if (Date.now() >= deadline) {
        await lockClient.releaseConnection(conn)
        return "busy"
      }
      await new Promise((resolve) => setTimeout(resolve, options.pollMs ?? CART_LOCK_POLL_MS))
    }
  } catch (err) {
    await lockClient.releaseConnection(conn)
    throw err
  }
  let released = false
  return {
    release: async () => {
      if (released) return
      released = true
      try {
        await conn.query("SELECT pg_advisory_unlock(hashtextextended($1, 0))", [key])
      } finally {
        await lockClient.releaseConnection(conn)
      }
    },
  }
}

function rejectCartBusy(res: MedusaResponse): void {
  res.status(409).json({
    type: "conflict",
    reason: CART_LINE_MUTATION_BUSY_REASON,
    message: "Another change to this cart is in progress. Retry the request.",
  })
}

async function readVariantVoucherRow(
  db: Knex,
  cartId: string,
  variantId: string
): Promise<Record<string, unknown> | undefined> {
  const r = await db.raw(
    `SELECT p.metadata AS product_metadata,
            (SELECT COALESCE(SUM(cli.quantity), 0)
               FROM cart_line_item cli
              WHERE cli.cart_id = ? AND cli.variant_id = pv.id
                AND cli.deleted_at IS NULL) AS existing_quantity
       FROM product_variant pv
       JOIN product p ON p.id = pv.product_id
      WHERE pv.id = ? AND pv.deleted_at IS NULL
      LIMIT 1`,
    [cartId, variantId]
  )
  return (r as { rows?: Array<Record<string, unknown>> }).rows?.[0]
}

/**
 * Story 6.3 (DW-15-330 p.1, KU-67.3): `POST /store/carts` z `items[]`.
 * Wpięty we wpis `ALL /store/carts*` — działa WYŁĄCZNIE dla POST na dokładnej
 * ścieżce tworzenia koszyka; inne metody i podścieżki (`/store/carts/:id/...`)
 * przechodzą bez zmian (linie obsługuje {@link voucherLineQuantityGuardMiddleware}).
 */
export async function voucherCartCreateQuantityGuardMiddleware(
  req: MedusaRequest<unknown, object>,
  res: MedusaResponse,
  next: MedusaNextFunction
): Promise<void> {
  const method = String((req as unknown as { method?: string }).method ?? "POST").toUpperCase()
  const segs = pathSegments(req)
  const cartsIdx = segs.indexOf("carts")
  if (method !== "POST" || cartsIdx < 0 || segs.length !== cartsIdx + 1) {
    next()
    return
  }
  const items = readBody(req).items
  if (!Array.isArray(items) || items.length === 0) {
    next()
    return
  }

  type Requested = { quantity: unknown; lineMarker: boolean }
  const byVariant = new Map<string, Requested[]>()
  for (const raw of items) {
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) continue
    const item = raw as Record<string, unknown>
    if (typeof item.variant_id !== "string" || item.variant_id.length === 0) continue
    const list = byVariant.get(item.variant_id) ?? []
    list.push({
      quantity: item.quantity === undefined ? 1 : item.quantity,
      lineMarker: isVoucherLine(parseJson(item.metadata), null),
    })
    byVariant.set(item.variant_id, list)
  }
  if (byVariant.size === 0) {
    next()
    return
  }

  const variantIds = [...byVariant.keys()]
  const db = req.scope.resolve(ContainerRegistrationKeys.PG_CONNECTION) as Knex
  const r = await db.raw(
    `SELECT pv.id AS variant_id, p.metadata AS product_metadata
       FROM product_variant pv
       JOIN product p ON p.id = pv.product_id
      WHERE pv.id IN (${variantIds.map(() => "?").join(", ")})
        AND pv.deleted_at IS NULL`,
    variantIds
  )
  const productMetaByVariant = new Map<string, Meta>()
  for (const row of (r as { rows?: Array<Record<string, unknown>> }).rows ?? []) {
    if (typeof row.variant_id === "string") {
      productMetaByVariant.set(row.variant_id, parseJson(row.product_metadata))
    }
  }

  for (const [variantId, requested] of byVariant) {
    const productVoucher = isVoucherLine(null, productMetaByVariant.get(variantId) ?? null)
    if (!productVoucher && !requested.some((entry) => entry.lineMarker)) continue
    // Kilka pozycji tego samego wariantu w `items[]` Medusa scala w jedną linię.
    let total: unknown = 0
    for (const entry of requested) {
      total = typeof total === "number" && typeof entry.quantity === "number"
        ? total + entry.quantity
        : entry.quantity
      if (typeof total !== "number") break
    }
    if (!isSupportedVoucherLineQuantity(total)) {
      rejectVoucherLineQuantity(res, total)
      return
    }
  }
  next()
}

export async function voucherLineQuantityGuardMiddleware(
  req: MedusaRequest<unknown, object>,
  res: MedusaResponse,
  next: MedusaNextFunction
): Promise<void> {
  // Express next() does not await the handler. Acquire only in the route.
  await guardVoucherLineQuantity(req, res, next, false)
}

/** Hold the lock across the actual handler, including writes after socket close. */
export async function runVoucherLineQuantityGuardedHandler(
  req: MedusaRequest<unknown, object>,
  res: MedusaResponse,
  handler: () => Promise<void>
): Promise<void> {
  await guardVoucherLineQuantity(req, res, handler, true)
}

async function guardVoucherLineQuantity(
  req: MedusaRequest<unknown, object>,
  res: MedusaResponse,
  next: () => void | Promise<void>,
  lockMutation: boolean
): Promise<void> {
  const segs = pathSegments(req)
  const cartsIdx = segs.indexOf("carts")
  // The route must lock the same decoded cart ID as the native handler.
  // Express also matches case-insensitively; raw URL parsing is insufficient.
  const cartId = lockMutation ? req.params.id : (cartsIdx >= 0 ? segs[cartsIdx + 1] : undefined)
  if (!cartId || (!lockMutation && segs[cartsIdx + 2] !== "line-items")) {
    await next()
    return
  }
  const lineId = lockMutation ? undefined : segs[cartsIdx + 3]
  const body = readBody(req)
  const requested = body.quantity === undefined ? 1 : body.quantity
  const db = req.scope.resolve(ContainerRegistrationKeys.PG_CONNECTION) as Knex

  if (lineId) {
    if (requested === 0) {
      await next()
      return
    }
    const r = await db.raw(
      `SELECT cli.metadata, p.metadata AS product_metadata
         FROM cart_line_item cli
         LEFT JOIN product p ON p.id = cli.product_id
        WHERE cli.id = ? AND cli.cart_id = ? AND cli.deleted_at IS NULL
        LIMIT 1`,
      [lineId, cartId]
    )
    const row = (r as { rows?: Array<Record<string, unknown>> }).rows?.[0]
    if (
      row &&
      isVoucherLine(parseJson(row.metadata), parseJson(row.product_metadata)) &&
      !isSupportedVoucherLineQuantity(requested)
    ) {
      rejectVoucherLineQuantity(res, requested)
      return
    }
    await next()
    return
  }

  const variantId = typeof body.variant_id === "string" ? body.variant_id : null
  if (!variantId) {
    await next()
    return
  }
  const row = await readVariantVoucherRow(db, cartId, variantId)
  if (!row || !isVoucherLine(parseJson(body.metadata), parseJson(row.product_metadata))) {
    await next()
    return
  }

  // Story 6.3 (DW-15-330 p.2): krotność istniejąca czytana POD blokadą koszyka,
  // trzymaną do końca handlera — równoległe dodanie czeka na zapis tego.
  const lock = lockMutation ? await acquireCartLineLock(db, cartId) : null
  if (lock === "busy") {
    rejectCartBusy(res)
    return
  }
  try {
    let existingQuantity: unknown = row.existing_quantity
    if (lock) {
      existingQuantity = (await readVariantVoucherRow(db, cartId, variantId))?.existing_quantity
    }
    const existing = Number(existingQuantity ?? 0)
    const effective = typeof requested === "number" ? existing + requested : requested
    if (!isSupportedVoucherLineQuantity(effective)) {
      rejectVoucherLineQuantity(res, effective)
      return
    }
    await next()
  } finally {
    if (lock) await lock.release()
  }
}
