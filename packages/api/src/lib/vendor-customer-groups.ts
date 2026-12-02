import type { Knex } from "knex"
import type { MedusaResponse } from "@medusajs/framework/http"

export type GroupRow = { id: string; name: string; metadata?: Record<string, unknown> | null; [key: string]: unknown }

// Length framing prevents namespace ambiguity even for a seller id containing ':'.
export function groupNamePrefix(sellerId: string): string {
  return `gp-scg:${Array.from(sellerId).length}:${sellerId}:`
}

export function technicalGroupName(sellerId: string, name: string): string {
  return groupNamePrefix(sellerId) + name
}

export function publicGroup(group: GroupRow, sellerId: string): GroupRow {
  const prefix = groupNamePrefix(sellerId)
  return { ...group, name: group.name.startsWith(prefix) ? group.name.slice(prefix.length) : group.name }
}

export function groupBody(body: unknown, create: boolean): { name?: string; metadata?: Record<string, unknown> } | null {
  if (!body || typeof body !== "object" || Array.isArray(body)) return null
  const { name, metadata, ...rest } = body as Record<string, unknown>
  if (Object.keys(rest).length || (create && name === undefined)) return null
  if (name !== undefined && (typeof name !== "string" || !name.trim() || name.trim().length > 255)) return null
  if (metadata !== undefined && (!metadata || typeof metadata !== "object" || Array.isArray(metadata))) return null
  // Ownership can never be written through metadata, including a forged r2 attribution.
  const clean = metadata === undefined ? undefined : { ...(metadata as Record<string, unknown>) }
  if (clean) delete clean.seller_id
  return { ...(name === undefined ? {} : { name: (name as string).trim() }), ...(clean === undefined ? {} : { metadata: clean }) }
}

export const GROUP_SCOPE_SQL = `FROM customer_group g
  JOIN gp_seller_customer_group l ON l.customer_group_id = g.id AND l.deleted_at IS NULL
  WHERE g.deleted_at IS NULL AND l.seller_id = ? AND l.market_id = ?`

export async function ownedGroup(db: Knex, sellerId: string, marketId: string, id: string): Promise<GroupRow | undefined> {
  const result = await db.raw(`SELECT g.* ${GROUP_SCOPE_SQL} AND g.id = ?`, [sellerId, marketId, id])
  return result.rows[0]
}

export function groupNotFound(res: MedusaResponse): void {
  res.status(404).json({ code: "NOT_FOUND", message: "Customer group not found" })
}

/** Core workflow errors may be serialized; never forward their technical name. */
export function groupConflict(error: unknown, res: MedusaResponse, name: string): void {
  const failure = error as { type?: string; message?: string } | null
  // Medusa 2.14 db-error-mapper reports a name uniqueness violation as invalid_data.
  if (!failure || (failure.type !== "duplicate_error" && !(failure.type === "invalid_data"
    && /^Customer group with name: [\s\S]*, already exists\.$/.test(failure.message ?? "")))) throw error
  res.status(409).json({ code: "DUPLICATE_ERROR", message: `Customer group with name: ${name}, already exists.` })
}

/** Also scope legacy/admin-added memberships: group ownership never widens customer access. */
export async function sellerGroupCustomers(db: Knex, groupId: string, sellerId: string): Promise<any[]> {
  const { rows } = await db.raw(`SELECT c.* FROM customer c
    JOIN customer_group_customer gc ON gc.customer_id = c.id AND gc.deleted_at IS NULL
    JOIN seller_seller_customer_customer sc ON sc.customer_id = c.id AND sc.deleted_at IS NULL
    WHERE c.deleted_at IS NULL AND gc.customer_group_id = ? AND sc.seller_id = ?
    ORDER BY c.id`, [groupId, sellerId])
  return rows
}

/** No unscoped graph expansion, including recursive groups.customers.groups fields. */
export async function sellerCustomerGroups(db: Knex, customerId: string, sellerId: string, marketId: string, withCustomers: boolean): Promise<GroupRow[]> {
  const { rows } = await db.raw(`SELECT g.* ${GROUP_SCOPE_SQL}
    AND EXISTS (SELECT 1 FROM customer_group_customer gc WHERE gc.customer_group_id = g.id
      AND gc.customer_id = ? AND gc.deleted_at IS NULL) ORDER BY g.id`, [sellerId, marketId, customerId])
  return Promise.all((rows as GroupRow[]).map(async (group) => ({
    ...publicGroup(group, sellerId),
    ...(withCustomers ? { customers: await sellerGroupCustomers(db, group.id, sellerId) } : {}),
  })))
}
