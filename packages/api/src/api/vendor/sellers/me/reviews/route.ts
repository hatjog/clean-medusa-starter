/**
 * GET /vendor/sellers/me/reviews — GP route (v1.17.0 Story 10.3, DW-15-172,
 * PO D-24/D-25).
 *
 * Reviews of the authenticated seller from the GP review store (table
 * `review`, link `seller_seller_review_review` — the same store
 * `scripts/gp-config-sync-reviews.ts` writes and `/store/reviews` reads),
 * review 10.3 R-4. The seller's market was verified by
 * `withVendorPanelMarket`, and the link is keyed by `seller_id`, so only this
 * seller's (and thus this market's) reviews are read. When the review tables
 * do not exist on this database the answer is an explicit empty list with
 * `source: "none"` (fail-closed, no 500).
 *
 * RBAC `seller:read` (`VENDOR_PANEL_ROUTE_POLICIES`).
 * Transport: `mercur-seller-context` (identity = `req.seller_context`).
 */
import type { MedusaResponse } from "@medusajs/framework/http"
import { ContainerRegistrationKeys } from "@medusajs/framework/utils"
import type { Knex } from "knex"

import {
  type VendorPanelRequest,
  badPagination,
  parsePagination,
  withVendorPanelMarket,
} from "../../../../../lib/vendor-panel-route"

const TABLES_SQL = `
  SELECT to_regclass('public.review') IS NOT NULL
     AND to_regclass('public.seller_seller_review_review') IS NOT NULL AS present`

const LIST_SQL = `
  SELECT r.id, r.reference, r.rating, r.customer_note, r.seller_note, r.created_at, r.updated_at
  FROM review r
  JOIN seller_seller_review_review ssrr ON ssrr.review_id = r.id AND ssrr.deleted_at IS NULL
  WHERE r.deleted_at IS NULL AND ssrr.seller_id = ?
  ORDER BY r.created_at DESC, r.id ASC
  LIMIT ? OFFSET ?`

const COUNT_SQL = `
  SELECT COUNT(DISTINCT r.id)::int AS count
  FROM review r
  JOIN seller_seller_review_review ssrr ON ssrr.review_id = r.id AND ssrr.deleted_at IS NULL
  WHERE r.deleted_at IS NULL AND ssrr.seller_id = ?`

export const GET = async (req: VendorPanelRequest, res: MedusaResponse): Promise<void> => {
  const page = parsePagination(req.query as Record<string, unknown>)
  if (!page) return badPagination(res)
  return withVendorPanelMarket(req, res, req.seller_context, async ({ sellerId, marketId }) => {
    const db = req.scope.resolve(ContainerRegistrationKeys.PG_CONNECTION) as Knex
    const tables = (await db.raw(TABLES_SQL)) as { rows: Array<{ present: boolean }> }
    if (!tables.rows[0]?.present) {
      res.json({ reviews: [], count: 0, offset: page.offset, limit: page.limit, source: "none", market_id: marketId })
      return
    }
    const [list, total] = await Promise.all([
      db.raw(LIST_SQL, [sellerId, page.limit, page.offset]),
      db.raw(COUNT_SQL, [sellerId]),
    ])
    res.json({
      reviews: (list as { rows: unknown[] }).rows,
      count: Number((total as { rows: Array<{ count: number }> }).rows[0]?.count ?? 0),
      offset: page.offset,
      limit: page.limit,
      source: "review_store",
      market_id: marketId,
    })
  })
}
