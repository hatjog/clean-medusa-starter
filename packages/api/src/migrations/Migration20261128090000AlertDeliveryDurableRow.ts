import { Migration } from "@medusajs/framework/mikro-orm/migrations"

/**
 * v1.17.0 Story 8.1 AC1/AC2 (FR-28 T1, AD-72, KU-72.3, KU-72.4, NFR-4).
 *
 * Trwały wiersz alarmu toru pieniądza: alarm jest ZAPISANY przed wysłaniem,
 * a job wysyłki ponawia go do skutku albo do wyczerpania z nazwanym wynikiem.
 *
 * Deduplikacja jest unikalnym kluczem W BAZIE `(source, market_key, dedup_key,
 * alert_day)` — nie w pamięci procesu: ten sam klucz z dwóch procesów daje
 * jeden wiersz (`INSERT … ON CONFLICT DO NOTHING`). `market_key` = `market_id`
 * albo `'-'` dla alarmów bez rynku (np. porażka całego przebiegu), bo NULL
 * w indeksie unikalnym nie deduplikuje.
 *
 * Tabela operacyjna bez RLS rynku: alarm przebiegu nie ma rynku, a odczyt
 * należy do operatora; payload niesie wyłącznie pola podane jawnie przez
 * producenta (bez DSN/URL kanałów — te są wyłącznie w env procesu, NFR-10).
 */
export const ALERT_DELIVERY_MIGRATION = "Migration20261128090000AlertDeliveryDurableRow" as const
export const ALERT_DELIVERY_TABLE = "alert_delivery" as const
export const ALERT_DELIVERY_STATUSES = ["pending", "delivered", "exhausted"] as const

const RUNTIME_ROLE = "medusa_store"
const T = ALERT_DELIVERY_TABLE

export class Migration20261128090000AlertDeliveryDurableRow extends Migration {
  async up(): Promise<void> {
    this.addSql(`
      CREATE TABLE IF NOT EXISTS ${T} (
        alert_id TEXT PRIMARY KEY,
        source TEXT NOT NULL CHECK (btrim(source) <> ''),
        market_key TEXT NOT NULL CHECK (btrim(market_key) <> ''),
        dedup_key TEXT NOT NULL CHECK (btrim(dedup_key) <> ''),
        alert_day DATE NOT NULL,
        alert_code TEXT NOT NULL,
        severity TEXT NOT NULL,
        payload JSONB NOT NULL,
        status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN (${ALERT_DELIVERY_STATUSES.map((s) => `'${s}'`).join(", ")})),
        attempt_count INTEGER NOT NULL DEFAULT 0 CHECK (attempt_count >= 0),
        max_attempts INTEGER NOT NULL CHECK (max_attempts > 0),
        next_attempt_at TIMESTAMPTZ NOT NULL DEFAULT now(),
        outcome_code TEXT,
        delivered_via TEXT,
        last_error TEXT,
        attempts JSONB NOT NULL DEFAULT '[]'::jsonb,
        created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
        updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
        CONSTRAINT ${T}_terminal_outcome_check CHECK (status = 'pending' OR outcome_code IS NOT NULL)
      )
    `)
    this.addSql(
      `CREATE UNIQUE INDEX IF NOT EXISTS ${T}_dedup_idx ON ${T} (source, market_key, dedup_key, alert_day)`
    )
    this.addSql(`CREATE INDEX IF NOT EXISTS ${T}_pending_idx ON ${T} (next_attempt_at) WHERE status = 'pending'`)
    this.addSql(`
      DO $$
      BEGIN
        IF EXISTS (SELECT FROM pg_roles WHERE rolname = '${RUNTIME_ROLE}') THEN
          GRANT SELECT, INSERT, UPDATE ON ${T} TO ${RUNTIME_ROLE};
        END IF;
      END
      $$
    `)
  }

  async down(): Promise<void> {
    this.addSql(`DROP TABLE IF EXISTS ${T}`)
  }
}
