/**
 * v1.17.0 Story 4.1 fix (DW-15-480, ADR-273):
 * POST /admin/operator/smoke/jobs/entitlement-expiry-sweeper/tick
 *
 * Runs ONE tick of the scheduled job `entitlement-expiry-sweeper` in this
 * (built) backend process — the same function the scheduler calls
 * (its default export), the same PG_CONNECTION pool and RLS hook, the
 * market context per roster through `runInSystemMarketContext` inside the job.
 * Exists only behind `GP_SMOKE_JOB_TRIGGERS=1` on a test instance (else 404).
 */
import type { MedusaContainer } from "@medusajs/framework/types"
import type { MedusaRequest, MedusaResponse } from "@medusajs/framework/http"

import entitlementExpirySweeper from "../../../../../../../jobs/entitlement-expiry-sweeper"
import { runSmokeTrigger } from "../../../../../../../lib/smoke-job-triggers"

export async function POST(req: MedusaRequest, res: MedusaResponse): Promise<void> {
  await runSmokeTrigger(req, res, async () => {
    const summary = await entitlementExpirySweeper(req.scope as unknown as MedusaContainer)
    if (!summary) throw new Error("expiry sweep skipped: pool shape unrecognised")
    return { job: "entitlement-expiry-sweeper", ...summary }
  })
}

// ADR-273: disabled smoke surfaces are absent from the native route registry.
import { defineFileConfig } from "@medusajs/framework/utils"
import { evaluateSmokeTriggerGate } from "../../../../../../../lib/smoke-job-triggers"
defineFileConfig({ isDisabled: () => !evaluateSmokeTriggerGate(process.env).enabled })
