import { Migration } from "@medusajs/framework/mikro-orm/migrations"

/** Accepted ADR-278: instance carrier has no market dimension; read-only operator variant. */
export class Migration1779026000000 extends Migration {
  async up(): Promise<void> {
    this.addSql(`GRANT gp_runtime_recovery_migrator TO CURRENT_USER`)
    this.addSql(`DROP POLICY IF EXISTS operator_instance_read ON instance_state_event_record`)
    this.addSql(`DROP POLICY IF EXISTS operator_instance_scope ON instance_state_event_record`)
    this.addSql(`CREATE POLICY operator_instance_scope ON instance_state_event_record AS PERMISSIVE FOR SELECT TO medusa_market_ops
      USING (instance_id = current_setting('app.gp_instance_id')
        AND current_setting('app.gp_operator_scope', true) = 'global')`)
    this.addSql(`REVOKE gp_runtime_recovery_migrator FROM CURRENT_USER`)
  }
  async down(): Promise<void> {
    throw new Error("GP_INSTANCE_SCOPE_FORWARD_ONLY: use roll-forward")
  }
}
