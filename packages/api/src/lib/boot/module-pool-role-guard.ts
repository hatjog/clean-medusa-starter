/** ADR-276 R2(b)-(c). Odczyt przez rolę puli, bez SET ROLE i bez danych rynku. */
export const MODULE_POOL_AUDIT_SQL = `
WITH ns AS (
  SELECT oid, nspname FROM pg_namespace
  WHERE nspname NOT IN ('information_schema') AND nspname !~ '^pg_'
), rels AS (
  SELECT c.*, n.nspname || '.' || c.relname AS relation
  FROM pg_class c JOIN ns n ON n.oid = c.relnamespace
), attrs AS (
  SELECT a.*, c.relation FROM pg_attribute a JOIN rels c ON c.oid = a.attrelid
  WHERE c.relkind IN ('r','p','v','m','f') AND a.attnum > 0 AND NOT a.attisdropped
)
SELECT jsonb_build_object(
 'role', (SELECT to_jsonb(r) - 'rolpassword' FROM pg_roles r WHERE rolname = current_user),
 'owners', COALESCE((SELECT jsonb_agg(name) FROM (
   SELECT 'relation:' || n.nspname || '.' || c.relname AS name FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
     WHERE c.relowner = (SELECT oid FROM pg_roles WHERE rolname = current_user)
   UNION ALL SELECT 'schema:' || nspname FROM pg_namespace WHERE nspowner = (SELECT oid FROM pg_roles WHERE rolname = current_user)
   UNION ALL SELECT 'function:' || oid::text FROM pg_proc WHERE proowner = (SELECT oid FROM pg_roles WHERE rolname = current_user)
 ) o), '[]'::jsonb),
 'memberships', COALESCE((SELECT jsonb_agg(roleid::text || ':' || member::text) FROM pg_auth_members
   WHERE roleid = (SELECT oid FROM pg_roles WHERE rolname = current_user)
      OR member = (SELECT oid FROM pg_roles WHERE rolname = current_user)), '[]'::jsonb),
 'tables', COALESCE((SELECT jsonb_agg(relation || ':' || p) FROM rels c
   CROSS JOIN unnest(ARRAY['SELECT','INSERT','UPDATE','DELETE','TRUNCATE','REFERENCES','TRIGGER']) p
   WHERE relkind IN ('r','p','v','m','f') AND has_table_privilege(current_user, c.oid, p)), '[]'::jsonb),
 'sequences', COALESCE((SELECT jsonb_agg(relation || ':' || p) FROM rels c
   CROSS JOIN unnest(ARRAY['USAGE','SELECT','UPDATE']) p
   WHERE relkind = 'S' AND has_sequence_privilege(current_user, c.oid, p)), '[]'::jsonb),
 'schemas', COALESCE((SELECT jsonb_agg(nspname || ':' || p) FROM pg_namespace n
   CROSS JOIN unnest(ARRAY['USAGE','CREATE']) p
   WHERE (p = 'CREATE' OR (nspname <> 'information_schema' AND nspname !~ '^pg_'))
     AND has_schema_privilege(current_user, n.oid, p)), '[]'::jsonb),
 'column_grants', COALESCE((SELECT jsonb_agg(relation || ':' || attname || ':' || x.privilege_type)
   FROM attrs a CROSS JOIN LATERAL aclexplode(a.attacl) x
   WHERE x.grantee IN (0, (SELECT oid FROM pg_roles WHERE rolname = current_user))
     AND x.privilege_type IN ('SELECT','INSERT','UPDATE','REFERENCES')), '[]'::jsonb),
 'columns', COALESCE((SELECT jsonb_agg(relation || ':' || attname || ':' || p) FROM attrs a
   CROSS JOIN unnest(ARRAY['SELECT','INSERT','UPDATE','REFERENCES']) p
   WHERE has_column_privilege(current_user, a.attrelid, a.attnum, p)), '[]'::jsonb),
 'attributes', COALESCE((SELECT jsonb_agg(jsonb_build_object('relation', relation, 'column', attname)) FROM attrs), '[]'::jsonb),
 'relations', COALESCE((SELECT jsonb_agg(jsonb_build_object('relation', relation, 'rls', relrowsecurity))
   FROM rels WHERE relkind IN ('r','p','v','m','f')), '[]'::jsonb)
) AS snapshot`

/**
 * Funkcja samowystarczalna: jej źródło trafia do TEGO SAMEGO dziecka co AD-76.
 * Błąd SQL jest odmową u wywołującego; nie ma ścieżki „nie udało się sprawdzić = start”.
 */
export async function auditModulePoolRole(
  client: { query: (sql: string) => Promise<{ rows: any[] }> },
  expectedRole: string,
  sql: string = MODULE_POOL_AUDIT_SQL,
): Promise<string[]> {
  const approved: Record<string, string[]> = {
    gp_workflow_engine: ["public.workflow_execution"],
    gp_auth_identity: ["public.auth_identity", "public.provider_identity"],
  }
  const tables = approved[expectedRole]
  if (!tables) return ["unknown_pool_role"]
  const s = (await client.query(sql)).rows[0]?.snapshot
  if (!s || !s.role) return ["role_snapshot_missing"]
  const errors: string[] = []
  const role = s.role
  if (role.rolname !== expectedRole || role.rolcanlogin !== true || role.rolconnlimit !== 8 ||
      ["rolsuper", "rolbypassrls", "rolcreatedb", "rolcreaterole", "rolreplication", "rolinherit"].some(k => role[k] !== false)) {
    errors.push("role_attributes")
  }
  const expectedTables = tables.flatMap(t => ["SELECT", "INSERT", "UPDATE", "DELETE"].map(p => `${t}:${p}`))
  expectedTables.push("gp_meta.stack_marker:SELECT")
  // Jawne column_grants są puste dla OBU pul; nie wykluczaj tabel z macierzy.
  const column_grants: string[] = []
  const equal = (key: string, expected: string[]) => {
    if (!Array.isArray(s[key]) || JSON.stringify([...new Set(s[key])].sort()) !== JSON.stringify([...new Set(expected)].sort())) errors.push(key)
  }
  equal("tables", expectedTables)
  equal("schemas", ["public:USAGE", "gp_meta:USAGE"])
  equal("owners", [])
  equal("memberships", [])
  equal("sequences", [])
  equal("column_grants", column_grants)
  const attributes = s.attributes
  if (!Array.isArray(attributes) || !Array.isArray(s.relations)) return [...errors, "catalog_shape"]
  const expectedColumns = attributes.flatMap((a: { relation: string; column: string }) =>
    ["SELECT", "INSERT", "UPDATE", "REFERENCES"].filter(p => expectedTables.includes(`${a.relation}:${p}`))
      .map(p => `${a.relation}:${a.column}:${p}`))
  equal("columns", [...expectedColumns, ...column_grants])
  for (const table of [...tables, "gp_meta.stack_marker"]) {
    if (!s.relations.some((r: { relation: string; rls: boolean }) => r.relation === table && r.rls === false) ||
        !attributes.some((a: { relation: string }) => a.relation === table)) errors.push(`relation_or_rls:${table}`)
  }
  return errors
}
