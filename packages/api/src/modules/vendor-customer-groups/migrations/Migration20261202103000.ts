import { Migration } from "@medusajs/framework/mikro-orm/migrations"

/** PO §57(a), story 10.3: GP link, not metadata ownership. Runtime: NEEDS-LIVE-RUN. */
export class Migration20261202103000 extends Migration {
  async up(): Promise<void> {
    this.addSql(`DO $$ BEGIN
      IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'medusa_store') THEN
        RAISE EXCEPTION 'GP_SCG_RUNTIME_ROLE_REQUIRED: medusa_store';
      END IF;
    END $$`)
    this.addSql(`CREATE TABLE IF NOT EXISTS gp_seller_customer_group (
      id text PRIMARY KEY,
      seller_id text NOT NULL REFERENCES seller(id) ON DELETE CASCADE,
      customer_group_id text NOT NULL REFERENCES customer_group(id) ON DELETE CASCADE,
      market_id text NOT NULL,
      created_at timestamptz NOT NULL DEFAULT now(),
      updated_at timestamptz NOT NULL DEFAULT now(),
      deleted_at timestamptz NULL
    )`)
    this.addSql(`CREATE UNIQUE INDEX IF NOT EXISTS gp_scg_group_owner
      ON gp_seller_customer_group(customer_group_id) WHERE deleted_at IS NULL`)
    this.addSql(`CREATE INDEX IF NOT EXISTS gp_scg_seller_market
      ON gp_seller_customer_group(seller_id, market_id) WHERE deleted_at IS NULL`)
    // Adopt only the r2 server-attributed groups with a real seller + market.
    // Unattributed groups stay hidden. No runtime fallback to metadata.
    this.addSql(`INSERT INTO gp_seller_customer_group(id, seller_id, customer_group_id, market_id)
      SELECT 'gpscg_' || g.id, s.id, g.id, s.metadata->'gp'->>'market_id'
      FROM customer_group g JOIN seller s ON s.id = g.metadata->>'seller_id'
      WHERE g.deleted_at IS NULL AND s.deleted_at IS NULL
        AND nullif(s.metadata->'gp'->>'market_id', '') IS NOT NULL
      ON CONFLICT DO NOTHING`)
    this.addSql(`UPDATE customer_group g
      SET name = 'gp-scg:' || char_length(l.seller_id) || ':' || l.seller_id || ':' || g.name,
          metadata = g.metadata - 'seller_id', updated_at = now()
      FROM gp_seller_customer_group l WHERE l.customer_group_id = g.id
        AND g.metadata->>'seller_id' = l.seller_id AND l.deleted_at IS NULL`)
    this.addSql(`ALTER TABLE gp_seller_customer_group ENABLE ROW LEVEL SECURITY`)
    this.addSql(`ALTER TABLE gp_seller_customer_group FORCE ROW LEVEL SECURITY`)
    this.addSql(`DROP POLICY IF EXISTS gp_scg_market ON gp_seller_customer_group`)
    this.addSql(`CREATE POLICY gp_scg_market ON gp_seller_customer_group FOR ALL TO medusa_store
      USING (market_id = nullif(current_setting('app.gp_market_id', true), ''))
      WITH CHECK (market_id = nullif(current_setting('app.gp_market_id', true), ''))`)
    this.addSql(`GRANT SELECT, INSERT, UPDATE, DELETE ON gp_seller_customer_group TO medusa_store`)
  }

  async down(): Promise<void> {
    throw new Error("GP_SELLER_CUSTOMER_GROUP_FORWARD_ONLY: ownership requires roll-forward")
  }
}
