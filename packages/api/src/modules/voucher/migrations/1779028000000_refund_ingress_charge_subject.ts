import { Migration } from "@medusajs/framework/mikro-orm/migrations"

/** Story 5.1 r3 / PO pkt 43: recovery legalnego charge.refunded bez PI.
 * Rozszerza CHECK istniejącego DLQ; nie zmienia polityk ani grantów runtime. */
export class Migration1779028000000 extends Migration {
  async up(): Promise<void> {
    this.addSql(`GRANT gp_runtime_recovery_migrator TO CURRENT_USER`)
    this.addSql(`SET ROLE gp_runtime_recovery_migrator`)
    this.addSql(`ALTER TABLE mor_policy_dlq_entry DROP CONSTRAINT IF EXISTS refund_ingress_instance_dlq_shape`)
    this.addSql(`ALTER TABLE mor_policy_dlq_entry ADD CONSTRAINT refund_ingress_instance_dlq_shape CHECK (
      market_id IS NOT NULL OR (source_job = 'stripe-refund-ingress'
        AND provenance_source = 'stripe-refund-ingress' AND event_class = 'permanent_data_defect'
        AND reason IN ('partial_refund_unsupported','refund_amount_invalid','refund_amount_or_currency_invalid',
          'refund_currency_missing','refund_link_unresolved','refund_market_outside_roster',
          'link_ambiguous','order_not_found','market_unresolved','market_ambiguous',
          'refund_payment_intent_id_missing','refund_redemptions_reversed_nonterminal',
          'refund_entitlement_transition_invalid')
        AND jsonb_typeof(payload_ref) = 'object'
        AND payload_ref->>'stripe_event_id' = event_id
        AND COALESCE(NULLIF(payload_ref->>'payment_intent_id', ''), payload_ref->>'charge_id') = subject_id) IS TRUE)`)
    this.addSql(`RESET ROLE`)
    this.addSql(`REVOKE gp_runtime_recovery_migrator FROM CURRENT_USER`)
  }
  async down(): Promise<void> {
    throw new Error("GP_REFUND_INGRESS_CHARGE_FORWARD_ONLY: recovery bez PI wymaga roll-forward")
  }
}
