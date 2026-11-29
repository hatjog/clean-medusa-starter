import { Migration } from "@medusajs/framework/mikro-orm/migrations"

/**
 * v1.17.0 Story 4.2 — transakcyjny outbox zdarzeń toru pieniądza (AD-80, ADR-269 wariant T3-A,
 * FR-6/FR-7/FR-11 T1, DW-15-404).
 *
 * Dwie tabele:
 *  - `domain_event_outbox` — koperta `envelope.v1` zdarzenia `gp.entitlements.*` zapisana W TEJ
 *    SAMEJ transakcji co zmiana stanu (API `appendOutboxEvent`, `domain-event-outbox.ts`).
 *    Append-only: treść wiersza jest niezmienna (trigger `domain_event_outbox_guard`), zmieniać
 *    wolno WYŁĄCZNIE kolumny stanu dostarczenia (klasa (b) AD-55: `delivery_state`,
 *    `attempt_count`, `next_attempt_at`, `last_error_code`, `delivered_at`), a stan terminalny
 *    (`delivered`, `dead_lettered`) jest zamrożony — żadna kolumna stanu dostarczenia już się nie
 *    zmienia. DELETE odrzucony, z JEDNYM wyjątkiem: wiersz terminalny usuwany przez rolę
 *    właściciela `gp_runtime_recovery_migrator` (ścieżka retencji klasy (b); okres i job — DW,
 *    nośnik klasy 3.8). Runtime `medusa_store` nie ma prawa DELETE.
 *  - `domain_event_outbox_consumption` — znacznik konsumpcji (konsument, zakres, id wiersza
 *    outboxu): konsument idempotentny po id wiersza w SWOIM zakresie (KU-80.5), INSERT-only;
 *    klucz obcy (outbox_id, instance_id, market_id) wiąże znacznik z wierszem tego samego zakresu.
 *
 * Granica RLS jak w Story 4.6 (`1779018600000`): właściciel `gp_runtime_recovery_migrator`,
 * polityka `market_isolation` TO `medusa_store` na OBU osiach (`app.gp_instance_id`,
 * `app.gp_market_id`), ENABLE + FORCE. Runtime: SELECT + INSERT oraz UPDATE wyłącznie kolumn
 * stanu dostarczenia; bez DELETE.
 */
const OUTBOX = "domain_event_outbox"
const CONSUMPTION = "domain_event_outbox_consumption"
const MARKET_SETTING = "current_setting('app.gp_market_id', true)"
const INSTANCE_SETTING = "current_setting('app.gp_instance_id', true)"
const RUNTIME_ROLE = "medusa_store"
const MIGRATION_ROLE = "gp_runtime_recovery_migrator"

export const DOMAIN_EVENT_OUTBOX_DELIVERY_COLUMNS = [
  "delivery_state",
  "attempt_count",
  "next_attempt_at",
  "last_error_code",
  "delivered_at",
] as const

export class Migration1779022000000 extends Migration {
  async up(): Promise<void> {
    this.addSql(`
      DO $$
      BEGIN
        IF NOT EXISTS (SELECT FROM pg_roles WHERE rolname = '${RUNTIME_ROLE}') THEN
          RAISE EXCEPTION 'Story 4.2: rola runtime ${RUNTIME_ROLE} nie istnieje — odmowa utworzenia outboxu bez adresata RLS';
        END IF;
        IF NOT EXISTS (SELECT FROM pg_roles WHERE rolname = '${MIGRATION_ROLE}') THEN
          CREATE ROLE ${MIGRATION_ROLE} NOLOGIN NOBYPASSRLS;
        END IF;
      END
      $$
    `)
    this.addSql(`ALTER ROLE ${MIGRATION_ROLE} NOLOGIN NOBYPASSRLS`)
    this.addSql(`GRANT ${MIGRATION_ROLE} TO CURRENT_USER`)

    this.addSql(`
      CREATE TABLE IF NOT EXISTS ${OUTBOX} (
        outbox_id TEXT PRIMARY KEY CHECK (btrim(outbox_id) <> ''),
        instance_id TEXT NOT NULL CHECK (btrim(instance_id) <> ''),
        market_id TEXT NOT NULL CHECK (btrim(market_id) <> ''),
        entitlement_id TEXT NOT NULL CHECK (btrim(entitlement_id) <> ''),
        event_type TEXT NOT NULL CHECK (event_type ~ '^gp\\.entitlements\\.[a-z0-9_]+\\.v[0-9]+$'),
        contract_version TEXT NOT NULL CHECK (contract_version = 'envelope.v1'),
        idempotency_key TEXT NOT NULL CHECK (btrim(idempotency_key) <> ''),
        envelope JSONB NOT NULL CHECK (jsonb_typeof(envelope) = 'object'),
        occurred_at TIMESTAMPTZ NOT NULL,
        delivery_state TEXT NOT NULL DEFAULT 'pending' CHECK (delivery_state IN ('pending','delivered','dead_lettered')),
        attempt_count INTEGER NOT NULL DEFAULT 0 CHECK (attempt_count >= 0),
        next_attempt_at TIMESTAMPTZ NOT NULL DEFAULT now(),
        last_error_code TEXT,
        delivered_at TIMESTAMPTZ,
        created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
        CONSTRAINT ${OUTBOX}_delivered_at CHECK ((delivery_state = 'delivered') = (delivered_at IS NOT NULL)),
        CONSTRAINT ${OUTBOX}_idempotency_unique UNIQUE (instance_id, market_id, idempotency_key),
        CONSTRAINT ${OUTBOX}_scope_unique UNIQUE (outbox_id, instance_id, market_id)
      )
    `)
    this.addSql(
      `CREATE INDEX IF NOT EXISTS ${OUTBOX}_pending_order_idx ON ${OUTBOX} ` +
        `(instance_id, market_id, entitlement_id, occurred_at, outbox_id) WHERE delivery_state = 'pending'`
    )
    this.addSql(`
      CREATE TABLE IF NOT EXISTS ${CONSUMPTION} (
        consumer TEXT NOT NULL CHECK (btrim(consumer) <> ''),
        outbox_id TEXT NOT NULL CHECK (btrim(outbox_id) <> ''),
        instance_id TEXT NOT NULL CHECK (btrim(instance_id) <> ''),
        market_id TEXT NOT NULL CHECK (btrim(market_id) <> ''),
        consumed_at TIMESTAMPTZ NOT NULL DEFAULT now(),
        PRIMARY KEY (consumer, instance_id, market_id, outbox_id),
        CONSTRAINT ${CONSUMPTION}_outbox_scope_fk FOREIGN KEY (outbox_id, instance_id, market_id)
          REFERENCES ${OUTBOX} (outbox_id, instance_id, market_id) ON DELETE CASCADE
      )
    `)

    // Append-only: treść niezmienna, stan terminalny zamrożony, DELETE wyłącznie wiersza
    // terminalnego przez właściciela (retencja).
    this.addSql(`
      CREATE OR REPLACE FUNCTION ${OUTBOX}_guard() RETURNS trigger
      LANGUAGE plpgsql AS $fn$
      BEGIN
        IF TG_OP = 'DELETE' THEN
          IF OLD.delivery_state IN ('delivered','dead_lettered') AND current_user = '${MIGRATION_ROLE}' THEN
            RETURN OLD;
          END IF;
          RAISE EXCEPTION 'GP_OUTBOX_APPEND_ONLY: DELETE z ${OUTBOX} odrzucony (outbox_id=%)', OLD.outbox_id
            USING ERRCODE = 'P0001';
        END IF;
        IF NEW.outbox_id IS DISTINCT FROM OLD.outbox_id
          OR NEW.instance_id IS DISTINCT FROM OLD.instance_id
          OR NEW.market_id IS DISTINCT FROM OLD.market_id
          OR NEW.entitlement_id IS DISTINCT FROM OLD.entitlement_id
          OR NEW.event_type IS DISTINCT FROM OLD.event_type
          OR NEW.contract_version IS DISTINCT FROM OLD.contract_version
          OR NEW.idempotency_key IS DISTINCT FROM OLD.idempotency_key
          OR NEW.envelope IS DISTINCT FROM OLD.envelope
          OR NEW.occurred_at IS DISTINCT FROM OLD.occurred_at
          OR NEW.created_at IS DISTINCT FROM OLD.created_at THEN
          RAISE EXCEPTION 'GP_OUTBOX_APPEND_ONLY: zmiana treści wiersza ${OUTBOX} odrzucona (outbox_id=%)', OLD.outbox_id
            USING ERRCODE = 'P0001';
        END IF;
        IF OLD.delivery_state IN ('delivered','dead_lettered') AND (
             NEW.delivery_state IS DISTINCT FROM OLD.delivery_state
          OR NEW.attempt_count IS DISTINCT FROM OLD.attempt_count
          OR NEW.next_attempt_at IS DISTINCT FROM OLD.next_attempt_at
          OR NEW.last_error_code IS DISTINCT FROM OLD.last_error_code
          OR NEW.delivered_at IS DISTINCT FROM OLD.delivered_at) THEN
          RAISE EXCEPTION 'GP_OUTBOX_TERMINAL_STATE: stan % wiersza % jest terminalny', OLD.delivery_state, OLD.outbox_id
            USING ERRCODE = 'P0001';
        END IF;
        RETURN NEW;
      END
      $fn$
    `)
    this.addSql(`DROP TRIGGER IF EXISTS ${OUTBOX}_guard_trg ON ${OUTBOX}`)
    this.addSql(
      `CREATE TRIGGER ${OUTBOX}_guard_trg BEFORE UPDATE OR DELETE ON ${OUTBOX} ` +
        `FOR EACH ROW EXECUTE FUNCTION ${OUTBOX}_guard()`
    )

    this.addSql(`ALTER TABLE ${OUTBOX} OWNER TO ${MIGRATION_ROLE}`)
    this.addSql(`ALTER TABLE ${CONSUMPTION} OWNER TO ${MIGRATION_ROLE}`)

    this.addSql(`SET ROLE ${MIGRATION_ROLE}`)
    for (const table of [OUTBOX, CONSUMPTION]) {
      this.addSql(`REVOKE ALL PRIVILEGES ON ${table} FROM ${RUNTIME_ROLE}`)
      this.addSql(`GRANT SELECT, INSERT ON ${table} TO ${RUNTIME_ROLE}`)
      this.addSql(`ALTER TABLE ${table} ENABLE ROW LEVEL SECURITY`)
      this.addSql(`ALTER TABLE ${table} FORCE ROW LEVEL SECURITY`)
      this.addSql(`DROP POLICY IF EXISTS market_isolation ON ${table}`)
      this.addSql(`
        CREATE POLICY market_isolation ON ${table}
          TO ${RUNTIME_ROLE}
          USING (instance_id = ${INSTANCE_SETTING} AND market_id = ${MARKET_SETTING})
          WITH CHECK (instance_id = ${INSTANCE_SETTING} AND market_id = ${MARKET_SETTING})
      `)
    }
    this.addSql(`GRANT UPDATE (${DOMAIN_EVENT_OUTBOX_DELIVERY_COLUMNS.join(", ")}) ON ${OUTBOX} TO ${RUNTIME_ROLE}`)
    // Ścieżka retencji (fix 4.2 #6): FORCE RLS obowiązuje też właściciela, więc usunięcie wiersza
    // terminalnego wymaga jawnej polityki — wyłącznie dla roli właściciela i wyłącznie stanów
    // terminalnych (trigger pilnuje tego samego warunku niezależnie od polityki).
    this.addSql(`DROP POLICY IF EXISTS retention_terminal_read ON ${OUTBOX}`)
    this.addSql(`DROP POLICY IF EXISTS retention_terminal_delete ON ${OUTBOX}`)
    this.addSql(
      `CREATE POLICY retention_terminal_read ON ${OUTBOX} FOR SELECT TO ${MIGRATION_ROLE} ` +
        `USING (delivery_state IN ('delivered','dead_lettered'))`
    )
    this.addSql(
      `CREATE POLICY retention_terminal_delete ON ${OUTBOX} FOR DELETE TO ${MIGRATION_ROLE} ` +
        `USING (delivery_state IN ('delivered','dead_lettered'))`
    )
    this.addSql(
      `COMMENT ON TABLE ${OUTBOX} IS 'Story 4.2 / ADR-269 T3-A: koperta toru pieniądza w transakcji mutatora; ` +
        `append-only, zmienne wyłącznie kolumny stanu dostarczenia (klasa (b) AD-55)'`
    )
    this.addSql(`COMMENT ON TABLE ${CONSUMPTION} IS 'Story 4.2 / KU-80.5: konsumpcja wiersza outboxu, idempotentna po outbox_id; INSERT-only'`)
    this.addSql(`RESET ROLE`)
    this.addSql(`REVOKE ${MIGRATION_ROLE} FROM CURRENT_USER`)
  }

  async down(): Promise<void> {
    this.addSql(`DROP TABLE IF EXISTS ${CONSUMPTION}`)
    this.addSql(`DROP TABLE IF EXISTS ${OUTBOX}`)
    this.addSql(`DROP FUNCTION IF EXISTS ${OUTBOX}_guard()`)
  }
}
