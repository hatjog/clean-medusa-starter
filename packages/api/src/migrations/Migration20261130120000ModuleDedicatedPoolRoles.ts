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
REVOKE ALL ON public.workflow_execution FROM PUBLIC, medusa_store, medusa_market_ops;
DO $$ DECLARE c record; BEGIN
  FOR c IN SELECT attname FROM pg_attribute WHERE attrelid = 'public.workflow_execution'::regclass AND attnum > 0 AND NOT attisdropped LOOP
    EXECUTE format('REVOKE SELECT (%I), INSERT (%I), UPDATE (%I), REFERENCES (%I) ON public.workflow_execution FROM PUBLIC, medusa_store, medusa_market_ops', c.attname, c.attname, c.attname, c.attname);
  END LOOP;
END $$;
`

export class Migration20261130120000ModuleDedicatedPoolRoles extends Migration {
  async up(): Promise<void> { this.addSql(MODULE_POOL_ROLES_UP_SQL) }
  async down(): Promise<void> {
    // Role mogły istnieć przed up(), a REVOKE historii nie wolno odwracać automatem.
    throw new Error("GP_MODULE_POOL_ROLLBACK_REQUIRES_OPERATOR_DISPOSITION")
  }
}
