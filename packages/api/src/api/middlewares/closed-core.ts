import type { MedusaRequest, MedusaResponse, MedusaNextFunction } from "@medusajs/framework/http"

/** ADR-276 P2: lista providerów payoutu GP jest pusta.
 * Otwarcie tej powierzchni wymaga nowego ADR i nośnika zweryfikowanego rynku.
 */
export function refuseCorePayoutWebhook(_req: MedusaRequest, res: MedusaResponse, _next: MedusaNextFunction) {
  return res.status(404).json({ code: "GP_PAYOUT_WEBHOOK_DISABLED", message: "Payout webhook is disabled" })
}

export const closedCoreRoutes = {
  className: "closed-core",
  routes: [{ matcher: "/hooks/payout", method: ["POST"] as "POST"[], middlewares: [refuseCorePayoutWebhook] }],
}
