/**
 * Story 4.2 R4 — jeden tick przekaźnika w procesie backendu, z jego PG_CONNECTION
 * i hookiem RLS. Istniejąca klasa operator i brama GP_SMOKE_JOB_TRIGGERS=1
 * na instancji testowej (ADR-273); bez dodatkowej emisji ani logiki przekaźnika.
 */
import type { MedusaContainer } from "@medusajs/framework/types"
import type { MedusaRequest, MedusaResponse } from "@medusajs/framework/http"

import { runDomainEventOutboxRelay } from "../../../../../../../jobs/domain-event-outbox-relay"
import { runSmokeTrigger, SmokeTriggerFailureError } from "../../../../../../../lib/smoke-job-triggers"
import { DomainEventOutboxError } from "../../../../../../../modules/voucher/domain-event-outbox"

export async function POST(req: MedusaRequest, res: MedusaResponse): Promise<void> {
  await runSmokeTrigger(req, res, async () => {
    try {
      const results = await runDomainEventOutboxRelay(req.scope as unknown as MedusaContainer)
      return { job: "domain-event-outbox-relay", results }
    } catch (err) {
      if (err instanceof DomainEventOutboxError) throw new SmokeTriggerFailureError(err.error_code)
      throw err
    }
  })
}

// ADR-273: disabled smoke surfaces are absent from the native route registry.
import { defineFileConfig } from "@medusajs/framework/utils"
import { evaluateSmokeTriggerGate } from "../../../../../../../lib/smoke-job-triggers"
defineFileConfig({ isDisabled: () => !evaluateSmokeTriggerGate(process.env).enabled })
