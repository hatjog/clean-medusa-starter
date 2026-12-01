import fs from "node:fs"
import path from "node:path"
import Module from "node:module"

describe("ADR-276 r15 — teardown zachowuje niezmienne audyty", () => {
  it("TRUNCATE obejmuje dane przypadku, pomija obie jawne tabele audytu także w weryfikacji", async () => {
    const file = require.resolve("@medusajs/test-utils/dist/database")
    const mod: any = new Module(file)
    mod.filename = file; mod.paths = (Module as any)._nodeModulePaths(path.dirname(file))
    mod._compile(fs.readFileSync(file, "utf8"), file)
    const db = mod.exports.dbTestUtilFactory()
    const sql: string[] = []
    db.pgConnection_ = { raw: async (query: string) => {
      sql.push(query)
      if (query.includes("information_schema.tables")) return { rows: ["cart", "operator_multi_vendor_flag_audit", "voucher_pii_consent_audit", "operator_t30_kickoff", "phase_b_smoke_gate_ratifications", "voucher_delivery_decision"].map(table_name => ({ table_name })) }
      if (/TRUNCATE.*audit/.test(query)) throw new Error("immutable_audit")
      return { rows: [] }
    } }
    await db.teardown({ schema: "public" })
    expect(sql.find(q => q.startsWith("TRUNCATE"))).toBe('TRUNCATE public."cart";')
    expect(sql.filter(q => q.includes("COUNT(*)")).join(" ")).not.toContain("audit")
  })
})
