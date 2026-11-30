import { writeFile } from "node:fs/promises"
import type { ExecArgs } from "@medusajs/framework/types"
import { ContainerRegistrationKeys } from "@medusajs/framework/utils"
import type { Knex } from "knex"
import { requireRuntimeInstanceId } from "../lib/runtime-instance-identity"
import { runPerRosterMarket } from "../lib/system-market-roster"
import { VOUCHER_BACKED_ENTITLEMENT_TYPES } from "../modules/voucher/voucher-code-state"

export default async function refundBridgePopulation({ container }: ExecArgs): Promise<void> {
  const output = process.env.GP_REFUND_BRIDGE_POPULATION_OUT
  if (!output) throw new Error("GP_REFUND_BRIDGE_POPULATION_OUT_REQUIRED")
  const instanceId = requireRuntimeInstanceId("refund-bridge-population")
  const db = container.resolve<Knex>(ContainerRegistrationKeys.PG_CONNECTION)
  const results = await runPerRosterMarket(container, { surface: "job", name: "refund-bridge-population" }, console,
    async (marketId) => {
      const result = await db.raw(`
        SELECT entitlement_type, count(*)::text AS total,
               count(*) FILTER (WHERE NULLIF(btrim(policy_snapshot->>'voucher_code'), '') IS NULL)::text AS missing_code,
               count(*) FILTER (WHERE NULLIF(btrim(policy_snapshot->>'voucher_code'), '') IS NOT NULL
                 AND NOT EXISTS (SELECT 1 FROM voucher v WHERE v.code = policy_snapshot->>'voucher_code'))::text AS dangling_code
          FROM entitlement_instance
         WHERE market_id = ? AND entitlement_type = ANY(?::text[])
         GROUP BY entitlement_type ORDER BY entitlement_type
      `, [marketId, [...VOUCHER_BACKED_ENTITLEMENT_TYPES]])
      return { market_id: marketId, counts: result.rows }
    })
  if (results.some((result) => result.status === "failed")) throw new Error("GP_REFUND_BRIDGE_POPULATION_FAILED")
  await writeFile(output, JSON.stringify({
    schema: "gp.refund-bridge-population/1", status: "MEASURED",
    environment: { instance_id: instanceId }, measured_at: new Date().toISOString(),
    markets: results,
  }, null, 2) + "\n")
}
