import { Migration } from "@medusajs/framework/mikro-orm/migrations"

/** Story 6.1 r2 / PO pkt 34. Duplikaty zastane wymagają decyzji operatora;
 * indeks ma odmówić migracji, zamiast kasować historyczne recovery. */
export class Migration20261129120000PaymentReturnRecovery extends Migration {
  async up(): Promise<void> {
    this.addSql(`ALTER TABLE deferred_issuance_trace
      ALTER COLUMN stripe_event_id DROP NOT NULL,
      ADD COLUMN buyer_mail JSONB,
      DROP CONSTRAINT deferred_issuance_trace_deferral_reason_check,
      ADD CONSTRAINT deferred_issuance_trace_deferral_reason_check CHECK (
        (deferral_reason = 'webhook_before_order' AND stripe_event_id IS NOT NULL) OR
        (deferral_reason = 'charged_without_order' AND stripe_event_id IS NULL
         AND provenance_source = 'return-resolver-psp-observation'
         AND trace_id = payment_intent_id || '#psp-observation')),
      ADD CONSTRAINT deferred_issuance_trace_buyer_mail_check CHECK (buyer_mail IS NULL OR (
        jsonb_typeof(buyer_mail) = 'object'
        AND buyer_mail ?& ARRAY['dispatch','row','content_key','reason']
        AND buyer_mail->>'dispatch' IN ('queued','sent','deferred')
        AND buyer_mail->>'row' = 'charged_without_order'
        AND buyer_mail->>'content_key' = 'return_row_charged_without_order'))`)
    this.addSql(`CREATE UNIQUE INDEX deferred_issuance_trace_pi_unique
      ON deferred_issuance_trace (instance_id, market_id, payment_intent_id)`)
  }
  async down(): Promise<void> {
    // Utrata dyspozycji lub proweniencji obserwacji wymaga jawnej dyspozycji operatora.
    this.addSql(`DO $$ BEGIN
      IF EXISTS (SELECT 1 FROM deferred_issuance_trace WHERE stripe_event_id IS NULL OR buyer_mail IS NOT NULL)
      THEN RAISE EXCEPTION 'payment_return_recovery_down_requires_disposition'; END IF;
    END $$`)
    this.addSql(`DROP INDEX deferred_issuance_trace_pi_unique`)
    this.addSql(`ALTER TABLE deferred_issuance_trace
      DROP CONSTRAINT deferred_issuance_trace_buyer_mail_check,
      DROP CONSTRAINT deferred_issuance_trace_deferral_reason_check,
      ADD CONSTRAINT deferred_issuance_trace_deferral_reason_check CHECK (deferral_reason = 'webhook_before_order'),
      DROP COLUMN buyer_mail, ALTER COLUMN stripe_event_id SET NOT NULL`)
  }
}
