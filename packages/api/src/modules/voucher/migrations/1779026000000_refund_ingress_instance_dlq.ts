import { Migration } from "@medusajs/framework/mikro-orm/migrations"

/** ADR-253 §3 / ADR-263 §4, PO pkt 43: rozszerzenie istniejącego DLQ.
 * Tylko nazwany producent odmów ingressu może dopisać wiersz bez rynku.
 * Nie powstaje osobna populacja recovery ani drugi kanał alarmowy. */
export class Migration1779026000000 extends Migration {
  async up(): Promise<void> {
    this.addSql(`GRANT gp_runtime_recovery_migrator TO CURRENT_USER`)
    this.addSql(`SET ROLE gp_runtime_recovery_migrator`)
    this.addSql(`ALTER TABLE mor_policy_dlq_entry ALTER COLUMN market_id DROP NOT NULL`)
    this.addSql(`ALTER TABLE mor_policy_dlq_entry ADD COLUMN IF NOT EXISTS payload_ref JSONB`)
    // Idempotencja: harness profili PG (voucher-redemption, redeem-for-seller, voucher-service-redeem)
    // wykonuje SQL wszystkich migracji modułu na bazie już zmigrowanej.
    this.addSql(`ALTER TABLE mor_policy_dlq_entry DROP CONSTRAINT IF EXISTS refund_ingress_instance_dlq_shape`)
    this.addSql(`ALTER TABLE mor_policy_dlq_entry ADD CONSTRAINT refund_ingress_instance_dlq_shape CHECK (
      market_id IS NOT NULL OR (source_job = 'stripe-refund-ingress'
        AND provenance_source = 'stripe-refund-ingress' AND event_class = 'permanent_data_defect'
        AND reason IN ('partial_refund_unsupported','refund_amount_invalid','refund_amount_or_currency_invalid',
          'refund_currency_missing','refund_link_unresolved','refund_market_outside_roster',
          'link_ambiguous','order_not_found','market_unresolved','market_ambiguous')
        AND jsonb_typeof(payload_ref) = 'object'
        AND payload_ref->>'stripe_event_id' = event_id
        AND payload_ref->>'payment_intent_id' = subject_id) IS TRUE)`)
    this.addSql(`DROP POLICY IF EXISTS refund_ingress_instance_append ON mor_policy_dlq_entry`)
    this.addSql(`CREATE POLICY refund_ingress_instance_append ON mor_policy_dlq_entry
      FOR INSERT TO medusa_store WITH CHECK (market_id IS NULL
        AND source_job = 'stripe-refund-ingress'
        AND instance_id = current_setting('app.gp_instance_id', true))`)
    this.addSql(`DROP POLICY IF EXISTS refund_ingress_operator_read ON mor_policy_dlq_entry`)
    this.addSql(`CREATE POLICY refund_ingress_operator_read ON mor_policy_dlq_entry
      FOR SELECT TO medusa_market_ops USING (market_id IS NULL AND source_job = 'stripe-refund-ingress'
        AND instance_id = current_setting('app.gp_instance_id', true)
        AND current_setting('app.gp_operator_scope', true) = 'global')`)
    this.addSql(`GRANT SELECT ON mor_policy_dlq_entry TO medusa_market_ops`)
    this.addSql(`RESET ROLE`)
    this.addSql(`REVOKE gp_runtime_recovery_migrator FROM CURRENT_USER`)
  }
  async down(): Promise<void> {
    throw new Error("GP_REFUND_INGRESS_DLQ_FORWARD_ONLY: dowód recovery wymaga roll-forward")
  }
}
