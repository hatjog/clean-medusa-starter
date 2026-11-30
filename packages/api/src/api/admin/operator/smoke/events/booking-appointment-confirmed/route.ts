/**
 * v1.17.0 Story 4.1 fix (DW-15-480, ADR-273):
 * POST /admin/operator/smoke/events/booking-appointment-confirmed
 *
 * Emits `gp.booking.appointment_confirmed.v1` on the event bus of this backend
 * process, so the real subscriber `entitlement-auto-redeem` handles it (same
 * pool, same RLS hook). Body: `{ entitlement_id, booking_ref?, market_id? }` —
 * the subscriber payload contract. Only behind `GP_SMOKE_JOB_TRIGGERS=1` on a
 * test instance (else 404).
 */
import type { MedusaRequest, MedusaResponse } from "@medusajs/framework/http"
import { Modules } from "@medusajs/framework/utils"

import {
  BOOKING_CONFIRMED_EVENT,
  bookingConfirmedPayload,
  runSmokeTrigger,
} from "../../../../../../lib/smoke-job-triggers"

type EventBusLike = { emit: (msg: { name: string; data: unknown }) => Promise<unknown> }

export async function POST(req: MedusaRequest, res: MedusaResponse): Promise<void> {
  await runSmokeTrigger(req, res, async () => {
    const data = bookingConfirmedPayload(req.body)
    const eventBus = req.scope.resolve(Modules.EVENT_BUS) as EventBusLike
    await eventBus.emit({ name: BOOKING_CONFIRMED_EVENT, data })
    return { event: BOOKING_CONFIRMED_EVENT, emitted: 1, market_id: data.market_id ?? null }
  })
}

// ADR-273: disabled smoke surfaces are absent from the native route registry.
import { defineFileConfig } from "@medusajs/framework/utils"
import { evaluateSmokeTriggerGate } from "../../../../../../lib/smoke-job-triggers"
defineFileConfig({ isDisabled: () => !evaluateSmokeTriggerGate(process.env).enabled })
