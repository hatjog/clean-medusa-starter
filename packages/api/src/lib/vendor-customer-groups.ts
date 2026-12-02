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

type GraphQuery = { graph: (input: Record<string, unknown>) => Promise<{ data: any[] }> }

/** Also scope legacy/admin-added memberships: group ownership never widens customer access. */
export async function sellerGroupCustomers(query: GraphQuery, groupId: string, sellerId: string): Promise<any[]> {
  const { data } = await query.graph({ entity: "customer_group", fields: ["id", "customers.*"], filters: { id: groupId } })
  const customers = data[0]?.customers ?? []
  if (!customers.length) return []
  const { data: links } = await query.graph({ entity: "seller_customer", fields: ["customer_id"],
    filters: { seller_id: sellerId, customer_id: customers.map((customer: { id: string }) => customer.id) } })
  const allowed = new Set(links.map((link) => link.customer_id))
  return customers.filter((customer: { id: string }) => allowed.has(customer.id))
}
