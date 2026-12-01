import { Migration } from "@medusajs/framework/mikro-orm/migrations"

/**
 * v1.17.0 Story 5.5 (FR-15 T2, AD-66, ADR-264, DW-15-328) — nośnik osoby-aktora
 * realizacji w kanonicznej `voucher_redemption`.
 *
 * Znacznik `1779032000000` zapisany w `specs/releases/v1.17.0/migration-registry.yaml`
 * (wpis `story_id: "5.5"`), następny po `1779030000000` (Story 4.3).
 *
 * ── Co dodaje ───────────────────────────────────────────────────────────────
 * Trzy kolumny `text NULL`: `channel` (`{panel, api, system}`), `actor_member_id`
 * (`member.id` z tokenu sesji panelu) i `actor_seller_id` (`seller_id` sesji,
 * zweryfikowany wobec członkostwa). Wyłącznie IDENTYFIKATORY — nazwa i e-mail
 * osoby nie są kolumnami (AD-80: PII poza ledgerem i kopertą); nazwę rozwiązuje
 * się przy ODCZYCIE, w obrębie sprzedawcy wiersza.
 *
 * ── Dlaczego `NOT VALID`, bez `SET NOT NULL` i bez backfillu (KU-66.5) ─────
 * Wiersze zastane nie mają wiarygodnego aktora — dopisanie go wsteczne byłoby
 * zmyśleniem faktu. `NOT VALID` egzekwuje ograniczenie dla KAŻDEGO NOWEGO
 * wiersza (INSERT), a zastanych nie sprawdza; tabela jest append-only (trigger
 * z `1779004000000`), więc żaden UPDATE nie „dotknie" wiersza zastanego.
 * Kolumny aktora zostają `NULL`-owalne: wiersz kanału `api`/`system` albo bez
 * kanału nie ma osoby.
 *
 * `up()` idempotentny (`ADD COLUMN IF NOT EXISTS`, `DROP CONSTRAINT IF EXISTS`).
 * `down()` zatrzymuje się, gdy istnieje choć jeden wiersz z atrybucją —
 * usunięcie kolumn skasowałoby fakt „kto zrealizował" (forward-fix).
 */
export class Migration1779032000000 extends Migration {
  async up(): Promise<void> {
    this.addSql(`
      ALTER TABLE IF EXISTS voucher_redemption
        ADD COLUMN IF NOT EXISTS channel text NULL,
        ADD COLUMN IF NOT EXISTS actor_member_id text NULL,
        ADD COLUMN IF NOT EXISTS actor_seller_id text NULL
    `)
    this.addSql(`
      ALTER TABLE IF EXISTS voucher_redemption
        DROP CONSTRAINT IF EXISTS voucher_redemption_channel_check
    `)
    this.addSql(`
      ALTER TABLE IF EXISTS voucher_redemption
        ADD CONSTRAINT voucher_redemption_channel_check
        CHECK (channel IS NULL OR channel IN ('panel','api','system')) NOT VALID
    `)
    this.addSql(`
      ALTER TABLE IF EXISTS voucher_redemption
        DROP CONSTRAINT IF EXISTS voucher_redemption_panel_actor_check
    `)
    this.addSql(`
      ALTER TABLE IF EXISTS voucher_redemption
        ADD CONSTRAINT voucher_redemption_panel_actor_check
        CHECK (channel IS DISTINCT FROM 'panel' OR (actor_member_id IS NOT NULL AND actor_seller_id IS NOT NULL)) NOT VALID
    `)
  }

  async down(): Promise<void> {
    this.addSql(`
      DO $$
      DECLARE
        attributed bigint := 0;
      BEGIN
        IF to_regclass('voucher_redemption') IS NOT NULL THEN
          SELECT count(*) INTO attributed
            FROM voucher_redemption
           WHERE channel IS NOT NULL OR actor_member_id IS NOT NULL OR actor_seller_id IS NOT NULL;
        END IF;
        IF attributed > 0 THEN
          RAISE EXCEPTION
            'GP_REDEMPTION_ACTOR_ROWS_PRESENT: % wierszy voucher_redemption niesie atrybucje '
            'aktora — rollback zatrzymany, bo usuniecie kolumn skasowaloby fakt realizacji (forward-fix).',
            attributed;
        END IF;
      END
      $$;
    `)
    this.addSql(`
      ALTER TABLE IF EXISTS voucher_redemption
        DROP CONSTRAINT IF EXISTS voucher_redemption_panel_actor_check
    `)
    this.addSql(`
      ALTER TABLE IF EXISTS voucher_redemption
        DROP CONSTRAINT IF EXISTS voucher_redemption_channel_check
    `)
    this.addSql(`
      ALTER TABLE IF EXISTS voucher_redemption
        DROP COLUMN IF EXISTS actor_seller_id,
        DROP COLUMN IF EXISTS actor_member_id,
        DROP COLUMN IF EXISTS channel
    `)
  }
}
