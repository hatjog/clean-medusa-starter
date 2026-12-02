/**
 * GET|POST /vendor/customer-groups — GP route (v1.17.0 Story 10.3, DW-15-172,
 * PO D-24/D-25).
 *
 * Customer groups are global in Medusa (no seller link in core 2.1.1). A group
 * belongs to a seller through `metadata.seller_id`, which THIS route's POST
 * writes (server side, from `req.seller_context`, never from the body) — so a
 * group created from the panel is the seller's own and shows up in its list.
 * An unattributed group is never shown (fail-closed).
 *
 * GET answers the panel's contract (`CustomerGroupData` in the vendor panel):
 * `{ customer_group_id, customer_group }` per item — review 10.3 R-5; the
 * seller filter and paging run IN the SQL query, not in memory. The panel
 * filters and sorts client-side and sends no paging, so the default page is
 * the whole (clamped) set.
 *
 * RBAC (`VENDOR_PANEL_ROUTE_POLICIES`): GET `seller:read`, POST `seller:update`.
 * Transport: `mercur-seller-context` (identity = `req.seller_context`).
 */
import type { MedusaResponse } from "@medusajs/framework/http"
import { ContainerRegistrationKeys } from "@medusajs/framework/utils"
import { createCustomerGroupsWorkflow } from "@medusajs/core-flows"
import type { Knex } from "knex"

import {
  type VendorPanelRequest,
  VENDOR_PANEL_MAX_LIMIT,
  badPagination,
  parsePagination,
  withVendorPanelMarket,
} from "../../../lib/vendor-panel-route"

type GroupRow = {
  id: string
  name: string | null
  metadata: Record<string, unknown> | null
  created_by: string | null
  created_at: string | Date
  updated_at: string | Date
}

const LIST_SQL = `
  SELECT id, name, metadata, created_by, created_at, updated_at
  FROM customer_group
  WHERE deleted_at IS NULL AND metadata->>'seller_id' = ?
  ORDER BY created_at DESC, id ASC
  LIMIT ? OFFSET ?`

const COUNT_SQL = `
  SELECT COUNT(*)::int AS count
  FROM customer_group
  WHERE deleted_at IS NULL AND metadata->>'seller_id' = ?`

export const GET = async (req: VendorPanelRequest, res: MedusaResponse): Promise<void> => {
  const page = parsePagination(req.query as Record<string, unknown>, { offset: 0, limit: VENDOR_PANEL_MAX_LIMIT })
  if (!page) return badPagination(res)
  return withVendorPanelMarket(req, res, req.seller_context, async ({ sellerId, marketId }) => {
    const db = req.scope.resolve(ContainerRegistrationKeys.PG_CONNECTION) as Knex
    const [list, total] = await Promise.all([
      db.raw(LIST_SQL, [sellerId, page.limit, page.offset]),
      db.raw(COUNT_SQL, [sellerId]),
    ])
    const rows = (list as { rows: GroupRow[] }).rows
    res.json({
      customer_groups: rows.map((g) => ({ customer_group_id: g.id, customer_group: g })),
      count: Number((total as { rows: Array<{ count: number }> }).rows[0]?.count ?? 0),
      offset: page.offset,
      limit: page.limit,
      market_id: marketId,
    })
  })
}

type CreateBody = { name?: unknown; metadata?: unknown }

export const POST = async (req: VendorPanelRequest, res: MedusaResponse): Promise<void> => {
  const body = (req.body ?? {}) as CreateBody
  const name = typeof body.name === "string" ? body.name.trim() : ""
  const metadata = body.metadata ?? {}
  if (!name || name.length > 255 || typeof metadata !== "object" || metadata === null || Array.isArray(metadata)) {
    res.status(400).json({ message: "name (1..255 chars) is required; metadata must be an object" })
    return
  }
  return withVendorPanelMarket(req, res, req.seller_context, async ({ sellerId, memberId, marketId }) => {
    const { result } = await createCustomerGroupsWorkflow(req.scope).run({
      input: {
        customersData: [
          {
            name,
            // seller_id LAST: the body can never attribute a group to another seller.
            metadata: { ...(metadata as Record<string, unknown>), seller_id: sellerId },
            created_by: memberId ?? undefined,
          },
        ],
      },
    })
    res.status(201).json({ customer_group: result[0], market_id: marketId })
  })
}
