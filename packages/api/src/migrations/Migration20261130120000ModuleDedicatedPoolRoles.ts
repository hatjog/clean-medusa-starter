import { Migration } from "@medusajs/framework/mikro-orm/migrations"

/** ADR-276. Bez hasła: aktywacja sekretów jest osobnym krokiem operatora. */
export const MODULE_POOL_ROLES_UP_SQL = `
DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'gp_workflow_engine') THEN
    CREATE ROLE gp_workflow_engine LOGIN NOSUPERUSER NOBYPASSRLS NOINHERIT NOCREATEDB NOCREATEROLE NOREPLICATION CONNECTION LIMIT 8;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'gp_auth_identity') THEN
    CREATE ROLE gp_auth_identity LOGIN NOSUPERUSER NOBYPASSRLS NOINHERIT NOCREATEDB NOCREATEROLE NOREPLICATION CONNECTION LIMIT 8;
  END IF;
END $$;
GRANT USAGE ON SCHEMA public, gp_meta TO gp_workflow_engine, gp_auth_identity;
GRANT SELECT ON gp_meta.stack_marker TO gp_workflow_engine, gp_auth_identity;
GRANT SELECT, INSERT, UPDATE, DELETE ON public.workflow_execution TO gp_workflow_engine;
GRANT SELECT, INSERT, UPDATE, DELETE ON public.auth_identity, public.provider_identity TO gp_auth_identity;
REVOKE ALL ON public.workflow_execution FROM medusa_store, medusa_market_ops;
`

export class Migration20261130120000ModuleDedicatedPoolRoles extends Migration {
  async up(): Promise<void> { this.addSql(MODULE_POOL_ROLES_UP_SQL) }
  async down(): Promise<void> {
    // Nie przywracamy szerokich grantów workflow; rollback konfiguracji wymaga decyzji.
    this.addSql(`REVOKE ALL ON public.workflow_execution, public.auth_identity, public.provider_identity, gp_meta.stack_marker FROM gp_workflow_engine, gp_auth_identity;
      REVOKE ALL ON SCHEMA public, gp_meta FROM gp_workflow_engine, gp_auth_identity;
      DROP ROLE gp_workflow_engine; DROP ROLE gp_auth_identity;`)
  }
}
