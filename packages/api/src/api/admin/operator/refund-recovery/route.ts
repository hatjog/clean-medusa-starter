import type { MedusaRequest, MedusaResponse } from "@medusajs/framework/http"
import { ContainerRegistrationKeys } from "@medusajs/framework/utils"
import type { Knex } from "knex"
import { runOperatorRoute } from "../../../middlewares/operator"

/** ADR-253 §3 / ADR-268: bez rynku, wyłącznie uwierzytelniony operator
 * swojej instancji. Wpisy pozostają w istniejącym DLQ; nie ma drugiego inboxu. */
export async function GET(req: MedusaRequest, res: MedusaResponse): Promise<void> {
  const rows = await runOperatorRoute(req, async () => {
    const db = req.scope.resolve(ContainerRegistrationKeys.PG_CONNECTION) as Knex
    return (await db.raw(`SELECT dlq_entry_id, instance_id, market_id, state, owner_type,
      owner_id, deadline, occurred_at, reason, payload_ref
      FROM mor_policy_dlq_entry WHERE source_job = 'stripe-refund-ingress'
        AND market_id IS NULL AND state = 'dlq_pending_ops_review'
      ORDER BY occurred_at, dlq_entry_id LIMIT 100`)).rows
  })
  res.json({ refund_recovery: rows })
}
