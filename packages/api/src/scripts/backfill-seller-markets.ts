import type { ExecArgs } from "@medusajs/framework/types"
import { ContainerRegistrationKeys } from "@medusajs/framework/utils"
import { readFile } from "node:fs/promises"
import type { Knex } from "knex"
import { runInSystemMarketContext } from "../lib/system-market-context"
import { ensureRlsPoolHook } from "../lib/rls-observation-mode"

type Assignment = { seller_id?: string; handle?: string; market_id: string }
export type SellerMarketPlan = { instance_id: string; assignments: Assignment[] }
type Seller = { id: string; handle: string; market_id: string | null }
const SAFE_ID = /^[a-zA-Z0-9_-]+$/
function validatePlan(value: SellerMarketPlan): void {
  if (!value || typeof value.instance_id !== "string" || !SAFE_ID.test(value.instance_id) || !Array.isArray(value.assignments) || !value.assignments.length) {
    throw new Error("GP_SELLER_MARKET_PLAN_REQUIRED: explicit instance and assignments required")
  }
  for (const a of value.assignments) {
    if (!a || typeof a.market_id !== "string" || !SAFE_ID.test(a.market_id) ||
      (Boolean(a.seller_id) === Boolean(a.handle)) ||
      (a.seller_id !== undefined && (typeof a.seller_id !== "string" || !SAFE_ID.test(a.seller_id))) ||
      (a.handle !== undefined && (typeof a.handle !== "string" || !SAFE_ID.test(a.handle)))) {
      throw new Error("GP_SELLER_MARKET_PLAN_INVALID: exactly one seller_id or handle and valid market required")
    }
  }
}
/** Backfill changes only missing metadata.gp.market_id. The explicit plan is the
 * source of authority, never a default market or an inferred member session.
 * Counts describe live, non-deleted sellers visible to the scoped connection.
 */
export async function backfillSellerMarkets(db: Knex, plan: SellerMarketPlan, apply = false) {
  validatePlan(plan)
  const origin = { surface: "workflow" as const, name: "backfill-seller-markets" }
  const inMarket = async <T>(market: string, work: () => Promise<T>): Promise<T> => {
    const [result] = await runInSystemMarketContext({ markets: [market], instanceId: plan.instance_id, origin }, work)
    return result
  }
  const read = async (connection: Knex): Promise<Seller[]> => {
    const result = await connection.raw(`SELECT id, handle, nullif(btrim(metadata->'gp'->>'market_id'), '') AS market_id
      FROM seller WHERE deleted_at IS NULL ORDER BY id`)
    return result.rows
  }
  const measurementMarket = plan.assignments[0].market_id
  const before = await inMarket(measurementMarket, () => read(db))
  const assignments = new Map<string, string>()
  for (const a of plan.assignments) {
    const matches = before.filter((s) => a.seller_id ? s.id === a.seller_id : s.handle === a.handle)
    if (matches.length !== 1) throw new Error("GP_SELLER_MARKET_TARGET_AMBIGUOUS: each assignment must match exactly one active seller")
    const seller = matches[0]
    const previous = assignments.get(seller.id) || seller.market_id
    if (previous && previous !== a.market_id) throw new Error(`GP_SELLER_MARKET_CONFLICT: ${seller.id}`)
    assignments.set(seller.id, a.market_id)
  }
  let updated = 0
  if (apply) {
    for (const [id, market] of assignments) {
      await inMarket(market, () => db.transaction(async (trx) => {
        // Recheck under lock: never overwrite a concurrent market assignment.
        const locked = await trx.raw(`SELECT nullif(btrim(metadata->'gp'->>'market_id'), '') AS market_id
          FROM seller WHERE id = ? AND deleted_at IS NULL FOR UPDATE`, [id])
        if (locked.rows.length !== 1) throw new Error(`GP_SELLER_MARKET_TARGET_MISSING: ${id}`)
        const current = locked.rows[0].market_id
        if (current && current !== market) throw new Error(`GP_SELLER_MARKET_CONFLICT: ${id}`)
        if (current) return
        const result = await trx.raw(`UPDATE seller SET metadata = jsonb_set(
          CASE WHEN jsonb_typeof(metadata) = 'object' THEN metadata ELSE '{}'::jsonb END, '{gp}',
          CASE WHEN jsonb_typeof(metadata->'gp') = 'object' THEN metadata->'gp' ELSE '{}'::jsonb END || jsonb_build_object('market_id', ?::text)),
          updated_at = now() WHERE id = ? AND deleted_at IS NULL
          AND nullif(btrim(metadata->'gp'->>'market_id'), '') IS NULL RETURNING id`, [market, id])
        updated += result.rows.length
      }))
    }
  }
  const after = await inMarket(measurementMarket, () => read(db))
  return { schema: "gp.seller-market-backfill/1", instance_id: plan.instance_id, apply,
    measurement_scope: "active_sellers_visible_to_scoped_connection", sellers: before.length,
    missing_before: before.filter((s) => !s.market_id).length,
    missing_after: after.filter((s) => !s.market_id).length,
    planned: [...assignments.keys()].filter((id) => !before.find((s) => s.id === id)?.market_id).length,
    updated, unmapped_missing_ids: after.filter((s) => !s.market_id && !assignments.has(s.id)).map((s) => s.id) }
}

/** medusa exec .../backfill-seller-markets.ts <plan.json> [apply=true] */
export default async function backfillSellerMarketsScript({ container, args }: ExecArgs) {
  if (!args?.[0]) throw new Error("GP_SELLER_MARKET_PLAN_REQUIRED: pass plan.json; dry-run is default")
  const plan = JSON.parse(await readFile(args[0], "utf8")) as SellerMarketPlan
  validatePlan(plan)
  if (plan.instance_id !== process.env.GP_INSTANCE_ID) throw new Error("GP_SELLER_MARKET_INSTANCE_MISMATCH")
  const db = container.resolve(ContainerRegistrationKeys.PG_CONNECTION) as Knex
  await ensureRlsPoolHook(db as never, container.resolve(ContainerRegistrationKeys.LOGGER))
  const result = await backfillSellerMarkets(db, plan, (args.includes("apply=true") || args.includes("--apply")))
  console.log(JSON.stringify(result))
  return result
}
