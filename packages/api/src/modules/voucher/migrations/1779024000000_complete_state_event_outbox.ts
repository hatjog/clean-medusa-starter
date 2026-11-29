import { Migration } from "@medusajs/framework/mikro-orm/migrations"

/** Story 4.3 / ADR-269, AD-78: wszystkie koperty, stabilny remis i nośnik instancji. */
export class Migration1779024000000 extends Migration {
  async up(): Promise<void> {
    // As in 4.2: db:migrate may run as a non-superuser that created the owner role.
    this.addSql(`GRANT gp_runtime_recovery_migrator TO CURRENT_USER`)
    this.addSql(`ALTER TABLE domain_event_outbox ADD COLUMN IF NOT EXISTS append_seq BIGINT GENERATED ALWAYS AS IDENTITY`)
    this.addSql(`ALTER TABLE domain_event_outbox DROP CONSTRAINT IF EXISTS domain_event_outbox_event_type_check`)
    this.addSql(`ALTER TABLE domain_event_outbox ADD CONSTRAINT domain_event_outbox_event_type_check
      CHECK (event_type ~ '^gp\\.(entitlements|payments)\\.[a-z0-9_]+\\.v[0-9]+$')`)
    // Nie zmieniamy znaczenia occurred_at. Przy remisie kolejność to kolejność INSERT w tx.
    this.addSql(`CREATE OR REPLACE FUNCTION domain_event_outbox_sequence_guard() RETURNS trigger LANGUAGE plpgsql AS $fn$
      BEGIN
        IF NEW.append_seq IS DISTINCT FROM OLD.append_seq THEN
          RAISE EXCEPTION 'GP_OUTBOX_APPEND_ONLY: append_seq jest niezmienne' USING ERRCODE = 'P0001';
        END IF;
        RETURN NEW;
      END $fn$`)
    this.addSql(`DROP TRIGGER IF EXISTS domain_event_outbox_sequence_guard_trg ON domain_event_outbox`)
    this.addSql(`CREATE TRIGGER domain_event_outbox_sequence_guard_trg BEFORE UPDATE ON domain_event_outbox
      FOR EACH ROW EXECUTE FUNCTION domain_event_outbox_sequence_guard()`)
    this.addSql(`CREATE INDEX IF NOT EXISTS domain_event_outbox_pending_sequence_idx ON domain_event_outbox
      (instance_id, market_id, entitlement_id, occurred_at, append_seq) WHERE delivery_state = 'pending'`)
    this.addSql(`CREATE TABLE IF NOT EXISTS instance_state_event_record (
      id TEXT PRIMARY KEY,
      instance_id TEXT NOT NULL CHECK (btrim(instance_id) <> ''),
      entitlement_id TEXT NOT NULL CHECK (btrim(entitlement_id) <> ''),
      event_type TEXT NOT NULL,
      record JSONB NOT NULL CHECK ((jsonb_typeof(record) = 'object'
        AND record->'scope'->>'instance_id' = instance_id
        AND record->'scope'->'market_id' = 'null'::jsonb) IS TRUE),
      occurred_at TIMESTAMPTZ NOT NULL,
      created_at TIMESTAMPTZ NOT NULL DEFAULT now()
    )`)
    this.addSql(`ALTER TABLE instance_state_event_record OWNER TO gp_runtime_recovery_migrator`)
    this.addSql(`ALTER TABLE instance_state_event_record ENABLE ROW LEVEL SECURITY`)
    this.addSql(`ALTER TABLE instance_state_event_record FORCE ROW LEVEL SECURITY`)
    this.addSql(`REVOKE ALL ON instance_state_event_record FROM PUBLIC, medusa_store, medusa_market_ops`)
    this.addSql(`GRANT INSERT ON instance_state_event_record TO medusa_store`)
    // ON CONFLICT(id) wymaga odczytu arbitra; runtime widzi wyłącznie id swojej instancji.
    this.addSql(`GRANT SELECT (id) ON instance_state_event_record TO medusa_store`)
    this.addSql(`GRANT SELECT ON instance_state_event_record TO medusa_market_ops`)
    this.addSql(`DROP POLICY IF EXISTS instance_append ON instance_state_event_record`)
    this.addSql(`CREATE POLICY instance_append ON instance_state_event_record FOR INSERT TO medusa_store
      WITH CHECK (instance_id = current_setting('app.gp_instance_id', true))`)
    this.addSql(`DROP POLICY IF EXISTS instance_conflict_key ON instance_state_event_record`)
    this.addSql(`CREATE POLICY instance_conflict_key ON instance_state_event_record FOR SELECT TO medusa_store
      USING (instance_id = current_setting('app.gp_instance_id', true))`)
    this.addSql(`DROP POLICY IF EXISTS operator_instance_read ON instance_state_event_record`)
    this.addSql(`CREATE POLICY operator_instance_read ON instance_state_event_record FOR SELECT TO medusa_market_ops
      USING (instance_id = current_setting('app.gp_instance_id', true)
        AND current_setting('app.gp_operator_scope', true) = 'global')`)
    this.addSql(`REVOKE gp_runtime_recovery_migrator FROM CURRENT_USER`)
  }

  async down(): Promise<void> {
    // Koperty gp.payments.* i wiersze AD-78 są trwałym dowodem; rollback wymaga dyspozycji ops.
    throw new Error("GP_STATE_EVENT_OUTBOX_FORWARD_ONLY: migracja dowodu wymaga roll-forward")
  }
}
