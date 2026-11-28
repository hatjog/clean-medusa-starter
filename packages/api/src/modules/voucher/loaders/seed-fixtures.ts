/**
 * voucher/loaders/seed-fixtures.ts — AC5 idempotent dev/test fixture seeder.
 *
 * Story v160-cleanup-25: runs on backend boot when NODE_ENV !== "production".
 * Idempotently upserts the 2 canonical E2E fixture vouchers so Story 8.8 AC6
 * Steps 5+6 (recipient claim page render) stay GREEN without needing a real
 * claim flow.
 *
 * Operator runbook (pre-prod DB rebuild per Story 1.8 doctrine):
 *   1. docker compose down && docker compose up -d postgres redis
 *   2. cd GP/backend && npx medusa db:migrate
 *   3. Backend boots → this loader fires → fixtures seeded automatically.
 *   To invalidate: psql -c "TRUNCATE voucher CASCADE" then restart backend
 *   (loader will re-seed with fresh rows).
 *
 * v1.15.0 Story 2.6 (FR-14e, AC2) — fixture'y DEKLARUJĄ RYNEK PER WIERSZ.
 * Do v1.14.0 obie fixture'y miały `market_id: null` („global voucher, E2E only",
 * migracja 1778112000000). Po włączeniu `FORCE ROW LEVEL SECURITY` na tabelach
 * modułu polityka `market_isolation` obejmuje TAKŻE właściciela tabel, czyli rolę
 * z `DATABASE_URL`, którą działa ten loader: `INSERT` z `market_id = NULL` jest
 * odrzucany przez `WITH CHECK`, a odczyty widziałyby zero wierszy. AC2 nie dawało
 * tu wyboru między naprawą fixture'ów a furtką `OR market_id IS NULL` w polityce:
 * furtka jest ZAKAZANA, więc naprawa idzie w fixture'ach.
 *
 * Loader ustawia `app.gp_market_id` NA SWOIM połączeniu (własna pula jest tu
 * wpisem allowlisty `_grow/db-connection-pool-allowlist.yaml`, nie wyjątkiem od
 * reguły) — inaczej sam by się nie przepuścił przez własną politykę. Rynek jest
 * JAWNY: `GP_VOUCHER_SEED_MARKET_ID` albo domyślnie `bonbeauty` (rynek, do którego
 * należą obaj fixture'owi sprzedawcy). Brak rynku = odmowa, nie `NULL`.
 */

import { ContainerRegistrationKeys } from "@medusajs/framework/utils"

import { requireRlsPoolHook } from "../../../lib/rls-boot-hook"
import { resolveRlsConnectionSource } from "../../../lib/rls-connection-source"
import { runInSystemMarketContext } from "../../../lib/system-market-context"

/** Domyślny rynek fixture'ów — jawny, nie `NULL` (Story 2.6 AC2). */
const DEFAULT_FIXTURE_MARKET_ID = "bonbeauty"

/** Ten sam kształt identyfikatora, który przyjmuje hook RLS. */
const SAFE_MARKET_ID_RE = /^[a-zA-Z0-9_-]+$/

interface FixtureSeed {
  code: string
  seller_id: string
  seller_name: string
  seller_handle: string
  product_title: string
  value_minor: number
  currency_code: string
  status: string
  expires_at: string | null
  events: Array<{ id: string; event_type: string; occurred_at: string }>
}

const E2E_FIXTURES: FixtureSeed[] = [
  {
    code: "E2E-IDLE-VOUCHER-001",
    seller_id: "sel_01CITYBEAUTY00000000000",
    seller_name: "City Beauty",
    seller_handle: "city-beauty",
    product_title: "Peeling kwasami",
    value_minor: 22000,
    currency_code: "PLN",
    status: "idle",
    expires_at: "2027-12-31T23:59:59Z",
    events: [
      { id: "evt-idle-001-created", event_type: "created", occurred_at: "2026-05-04T08:00:00Z" },
      { id: "evt-idle-001-sent", event_type: "sent", occurred_at: "2026-05-04T08:01:00Z" },
    ],
  },
  {
    code: "E2E-CLAIMED-VOUCHER-002",
    seller_id: "sel_01KREMIDOTYK0000000000",
    seller_name: "Kremidotyk",
    seller_handle: "kremidotyk",
    product_title: "Peeling węglowy",
    value_minor: 24000,
    currency_code: "PLN",
    status: "claimed",
    expires_at: "2027-12-31T23:59:59Z",
    events: [
      { id: "evt-claimed-002-created", event_type: "created", occurred_at: "2026-05-04T09:00:00Z" },
      { id: "evt-claimed-002-sent", event_type: "sent", occurred_at: "2026-05-04T09:01:00Z" },
      { id: "evt-claimed-002-opened", event_type: "opened", occurred_at: "2026-05-04T10:00:00Z" },
      { id: "evt-claimed-002-claimed", event_type: "claimed", occurred_at: "2026-05-04T10:05:00Z" },
    ],
  },
]

/** Pochodzenie wykonania systemowego (AD-21) dla seeda fixture'ów. */
export const SEED_FIXTURES_ORIGIN = { surface: "job", name: "voucher-seed-fixtures" } as const

/**
 * Medusa 2 module loaders receive `({ container, options, ... })`.
 *
 * v1.17.0 Story 3.6 (AD-53 pkt 6, ADR-252, DW-15-382): seeder NIE ma już własnej
 * `pg.Pool` z `DATABASE_URL`. Połączenia idą przez `PG_CONNECTION` z kontenera
 * modułu (pula Knexa łatana `installRlsPoolHook`), a nośnikiem kontekstu jest
 * `runInSystemMarketContext` dla JEDNEGO, jawnie zadeklarowanego rynku
 * fixture'ów („seed per rynek”). Hook ustawia `SET ROLE medusa_store` + GUC rynku
 * na pozyskaniu połączenia — loader nie woła już `set_config` sam (jeden nośnik,
 * AD-21 §4). Brak `PG_CONNECTION` = nazwany błąd (`RlsConnectionSourceError`),
 * nie cicha degradacja do własnej puli.
 *
 * Env guards (post-review F3 + F8):
 *   - production            → skip (never seed prod)
 *   - test (NODE_ENV=test)  → skip unless GP_VOUCHER_SEED_E2E=1 explicitly opt-in
 *   - dev / undefined       → seed
 *   - strict mode           → re-throw on error when GP_VOUCHER_SEED_STRICT=1
 *                             OR when running under NODE_ENV=test (so CI catches drift)
 */
export default async function voucherSeedFixturesLoader(
  arg?: unknown,
): Promise<void> {
  if (process.env.NODE_ENV === "production") return

  const isTest = process.env.NODE_ENV === "test"
  const optInE2E = process.env.GP_VOUCHER_SEED_E2E === "1"
  if (isTest && !optInE2E) {
    // Tests own their own DB state; never auto-seed.
    return
  }

  const strict = process.env.GP_VOUCHER_SEED_STRICT === "1" || isTest

  // Story 2.6 AC2 — rynek fixture'ów jest JAWNY i walidowany kształtem, który
  // przyjmuje hook RLS. Wartość spoza tego kształtu zostałaby po cichu odrzucona
  // przez `set_config` + politykę, czyli wyglądałaby jak „seed nic nie zrobił".
  const marketId = process.env.GP_VOUCHER_SEED_MARKET_ID?.trim() || DEFAULT_FIXTURE_MARKET_ID
  if (!SAFE_MARKET_ID_RE.test(marketId)) {
    const msg =
      `[voucher/seed-fixtures] GP_VOUCHER_SEED_MARKET_ID='${marketId}' nie ma ` +
      "kształtu przyjmowanego przez politykę RLS — seed odmawia zamiast wstawiać " +
      "wiersze, których nikt potem nie zobaczy"
    if (strict) throw new Error(msg)
    console.warn(msg)
    return
  }

  try {
    const container =
      (arg as { container?: Record<string, any> } | undefined)?.container ??
      (arg as Record<string, any> | undefined)
    const source = resolveRlsConnectionSource(
      container,
      ContainerRegistrationKeys.PG_CONNECTION,
    )
    // Fix S1-R6 (R1/R4/R8): loader działa przy boocie modułu, PRZED pierwszym
    // żądaniem HTTP, czyli przed leniwą instalacją hooka w middleware. Hook jest
    // instalowany TU, na tym samym PG_CONNECTION; brak hooka = nazwany błąd.
    const pgConnection =
      container?.[ContainerRegistrationKeys.PG_CONNECTION] ??
      container?.resolve?.(ContainerRegistrationKeys.PG_CONNECTION)
    await requireRlsPoolHook(pgConnection, SEED_FIXTURES_ORIGIN.name)

    await runInSystemMarketContext(
      { markets: [marketId], origin: SEED_FIXTURES_ORIGIN },
      async (market) => {
        // JEDNO połączenie na cały seed: pozyskane WEWNĄTRZ kontekstu rynku,
        // a hook (zainstalowany wyżej) ustawia na nim rolę i GUC rynku przed INSERT-em.
        const client = await source.connect()
        try {
          for (const fx of E2E_FIXTURES) {
            await client.query(
              `INSERT INTO voucher (code, market_id, seller_id, seller_name, seller_handle, product_title, value_minor, currency_code, status, expires_at, created_at, updated_at)
               VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, NOW(), NOW())
               ON CONFLICT (code) DO NOTHING`,
              [
                fx.code,
                market,
                fx.seller_id,
                fx.seller_name,
                fx.seller_handle,
                fx.product_title,
                fx.value_minor,
                fx.currency_code,
                fx.status,
                fx.expires_at,
              ]
            )
            for (const evt of fx.events) {
              await client.query(
                `INSERT INTO voucher_event (id, voucher_code, event_type, occurred_at, created_at)
                 VALUES ($1, $2, $3, $4, NOW())
                 ON CONFLICT (id) DO NOTHING`,
                [evt.id, fx.code, evt.event_type, evt.occurred_at]
              )
            }
          }
        } finally {
          client.release()
        }
      },
    )
    console.log(
      `[voucher/seed-fixtures] E2E fixtures seeded (idempotent, market_id=${marketId})`
    )
  } catch (err) {
    console.error("[voucher/seed-fixtures] Seed error:", err)
    if (strict) throw err
  }
}
