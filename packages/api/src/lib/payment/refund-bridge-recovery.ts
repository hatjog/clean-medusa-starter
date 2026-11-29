import { enqueueAlert } from "../alert-delivery-durable"
import { recordEventDeadLetter, type DlqQueryClient } from "../events/event-dead-letter"
import { classifyEventFailure, PermanentEventDataDefectError } from "../events/event-failure-classification"

export const REFUND_BRIDGE_MISSING_CODE = "GP_REFUND_VOUCHER_BRIDGE_MISSING"
export const REFUND_BRIDGE_RECOVERY_SOURCE = "stripe-payment-audit-refund-bridge"

export type RefundBridgeRecoveryContext = {
  instance_id: string
  market_id: string
  event_id: string
}

export async function recordRefundBridgeRecovery(
  client: DlqQueryClient,
  context: RefundBridgeRecoveryContext,
  entitlementId: string,
  now: Date
): Promise<string> {
  const row = await recordEventDeadLetter(client, {
    instance_id: context.instance_id,
    market_id: context.market_id,
    source_job: REFUND_BRIDGE_RECOVERY_SOURCE,
    event_id: context.event_id,
    subject_id: entitlementId,
    classification: classifyEventFailure(
      new PermanentEventDataDefectError(REFUND_BRIDGE_MISSING_CODE, "refund voucher bridge missing")
    ),
    occurred_at: now,
  })
  await enqueueAlert(
    client,
    { source: REFUND_BRIDGE_RECOVERY_SOURCE, market_id: context.market_id, dedup_key: row.dlq_entry_id },
    {
      severity: "ERROR",
      code: REFUND_BRIDGE_MISSING_CODE,
      message: "Zwrot bez mostu kodu wymaga obsługi recovery.",
      context: {
        instance_id: context.instance_id,
        market_id: context.market_id,
        dlq_entry_id: row.dlq_entry_id,
        entitlement_id: entitlementId,
        owner: "operator_role:ops-recovery",
      },
    },
    { now: () => now }
  )
  return row.dlq_entry_id
}
