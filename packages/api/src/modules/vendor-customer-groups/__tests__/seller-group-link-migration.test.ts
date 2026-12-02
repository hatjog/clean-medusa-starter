import { Migration20261202103000 } from "../migrations/Migration20261202103000"
import { technicalGroupName, publicGroup } from "../../../lib/vendor-customer-groups"

it("10.3 r3 migration owns the link, adopts r2 attribution once and enforces market RLS", async () => {
  const sql: string[] = []
  const migration = Object.create(Migration20261202103000.prototype)
  migration.addSql = (statement: string) => sql.push(statement)
  await migration.up()
  const text = sql.join("\n")
  expect(text).toMatch(/seller_id text NOT NULL REFERENCES seller\(id\)/)
  expect(text).toMatch(/customer_group_id text NOT NULL REFERENCES customer_group\(id\)/)
  expect(text).toMatch(/UNIQUE INDEX[\s\S]*customer_group_id[\s\S]*WHERE deleted_at IS NULL/)
  expect(text).toMatch(/FORCE ROW LEVEL SECURITY/)
  expect(text.indexOf("DROP POLICY IF EXISTS gp_scg_market")).toBeLessThan(text.indexOf("CREATE POLICY gp_scg_market"))
  expect(text).toMatch(/IF NOT EXISTS \(SELECT 1 FROM pg_roles WHERE rolname = 'medusa_store'\)/)
  expect(text).toMatch(/RAISE EXCEPTION 'GP_SCG_RUNTIME_ROLE_REQUIRED: medusa_store'/)
  expect(text).toMatch(/WITH CHECK \(market_id = nullif\(current_setting\('app.gp_market_id'/)
  expect(text).toMatch(/metadata = g.metadata - 'seller_id'/)
  await expect(migration.down()).rejects.toThrow("FORWARD_ONLY")
})
it.each(["VIP", "Stałe klientki", "gp-scg:5:sel_b:VIP", "x".repeat(255)])("technical name framing preserves label %s", (name) => {
  const a = technicalGroupName("sel_a", name)
  const b = technicalGroupName("sel_b", name)
  expect(a).not.toBe(b)
  expect(publicGroup({ id: "cg", name: a }, "sel_a").name).toBe(name)
})
