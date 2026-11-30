import { auditModulePoolRole, MODULE_POOL_AUDIT_SQL } from "../module-pool-role-guard"

const tables = ["public.workflow_execution", "gp_meta.stack_marker"]
const fixture = () => ({
  role: { rolname: "gp_workflow_engine", rolcanlogin: true, rolsuper: false, rolbypassrls: false,
    rolcreatedb: false, rolcreaterole: false, rolreplication: false, rolinherit: false, rolconnlimit: 8 },
  owners: [], memberships: [], sequences: [], column_grants: [],
  schemas: ["public:USAGE", "gp_meta:USAGE"],
  tables: ["public.workflow_execution:SELECT", "public.workflow_execution:INSERT",
    "public.workflow_execution:UPDATE", "public.workflow_execution:DELETE", "gp_meta.stack_marker:SELECT"],
  columns: tables.flatMap(t => (t.endsWith("stack_marker") ? ["SELECT"] : ["SELECT", "INSERT", "UPDATE"])
    .map(p => `${t}:id:${p}`)),
  attributes: tables.map(relation => ({ relation, column: "id" })),
  relations: tables.map(relation => ({ relation, rls: false })),
})

describe("ADR-276 R2(c) — macierz efektywnych uprawnień", () => {
  const audit = async (snapshot: any) => auditModulePoolRole({ query: async () => ({ rows: [{ snapshot }] }) }, "gp_workflow_engine")
  it("akceptuje dokładną macierz", async () => { expect(await audit(fixture())).toEqual([]) })
  it.each([
    ["tables", "gp_meta.stack_marker:INSERT"],
    ["tables", "public.workflow_execution:TRUNCATE"],
    ["column_grants", "public.customer:email:SELECT"],
    ["column_grants", "gp_meta.stack_marker:instance_id:UPDATE"],
    ["columns", "gp_meta.stack_marker:id:UPDATE"],
    ["sequences", "public.unrelated_seq:USAGE"],
    ["schemas", "public:CREATE"],
    ["owners", "public.a_function"],
    ["memberships", "another_role"],
  ])("KU-79.24 odmawia nadmiaru %s %s", async (key, extra) => {
    const s: any = fixture(); s[key].push(extra)
    expect(await audit(s)).not.toEqual([])
  })
  it("odmawia niepełnego DML zamiast OR przywilejów", async () => {
    const s = fixture(); s.tables = s.tables.filter(x => !x.endsWith(":INSERT"))
    expect(await audit(s)).not.toEqual([])
  })
  it.each(["rolsuper", "rolbypassrls", "rolcreatedb", "rolcreaterole", "rolreplication", "rolinherit"])("odmawia %s", async key => {
    const s: any = fixture(); s.role[key] = true; expect(await audit(s)).not.toEqual([])
  })
  it("odmawia RLS i brakującej relacji", async () => {
    const s = fixture(); s.relations[0].rls = true; expect(await audit(s)).not.toEqual([])
    s.relations = []; expect(await audit(s)).not.toEqual([])
  })
  it("SQL skanuje kolumny także relacji z allowlisty i każdy przywilej osobno", () => {
    expect(MODULE_POOL_AUDIT_SQL).toContain("aclexplode(a.attacl)")
    expect(MODULE_POOL_AUDIT_SQL).toContain("has_column_privilege(current_user, a.attrelid, a.attnum, p)")
    expect(MODULE_POOL_AUDIT_SQL).toContain("has_table_privilege(current_user, c.oid, p)")
    expect(MODULE_POOL_AUDIT_SQL).toContain("has_sequence_privilege(current_user, c.oid, p)")
    expect(MODULE_POOL_AUDIT_SQL).toContain("FROM pg_class c JOIN pg_namespace n")
    expect(MODULE_POOL_AUDIT_SQL).toContain("p = 'CREATE' OR")
  })
})


it("rollback ról wymaga jawnej dyspozycji zamiast usuwać zastane role", async () => {
  const { Migration20261130120000ModuleDedicatedPoolRoles } = require("../../../migrations/Migration20261130120000ModuleDedicatedPoolRoles")
  await expect(Migration20261130120000ModuleDedicatedPoolRoles.prototype.down.call({})).rejects.toThrow("GP_MODULE_POOL_ROLLBACK_REQUIRES_OPERATOR_DISPOSITION")
})
