/** Trwała odmowa danych; ingress zapisuje ją dopiero po rollbacku workflow.
 * Zwykłe błędy infrastruktury pozostają błędami przejściowymi (HTTP 500). */
export type RefundWorkflowRefusalReason =
  | "refund_redemptions_reversed_nonterminal"
  | "refund_entitlement_transition_invalid"

export class RefundWorkflowRefusal extends Error {
  constructor(
    readonly reason: RefundWorkflowRefusalReason,
    readonly context: { entitlement_id: string; order_id: string; state: string },
    message: string
  ) {
    super(message)
    this.name = "RefundWorkflowRefusal"
  }
}
