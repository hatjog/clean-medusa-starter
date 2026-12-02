import { marketContextStorage } from "../../../lib/market-context"
import { technicalGroupName } from "../../../lib/vendor-customer-groups"
import { requireMercurServerModule } from "../../../lib/mercur-module-loader"

jest.mock("../../../lib/http-market-context", () => ({
  ...jest.requireActual("../../../lib/http-market-context"),
  resolveSellerMarketId: async () => "bonbeauty",
}))

// Test-only negative control: the original core handlers expose both salons.
const detail = process.env.GP_TEST_10_3_CORE_PROJECTION === "1"
  ? requireMercurServerModule<any>("core", "api", "vendor", "customers", "[id]", "route.js").GET
  : require("../customers/[id]/route").GET
const list = process.env.GP_TEST_10_3_CORE_PROJECTION === "1"
  ? requireMercurServerModule<any>("core", "api", "vendor", "customers", "route.js").GET
  : require("../customers/route").GET
beforeAll(() => { process.env.GP_INSTANCE_ID ||= "gp-unit-test" })

it.each([["detail", detail], ["list", list]])("10.3 r4 %s: core groups are replaced with owned groups and seller members", async (_name, handler) => {
  const foreign = { id: "cg_b", name: technicalGroupName("sel_b", "Secret"), customers: [{ id: "cus_b" }] }
  const own = { id: "cg_a", name: technicalGroupName("sel_a", "VIP") }
  const graph = jest.fn(async ({ entity }: any) => ({ data: entity === "seller_customer" ? [{ customer_id: "cus_shared" }] : [{ id: "cus_shared", groups: [own, foreign] }] }))
  const raw = jest.fn(async (sql: string) => ({ rows: sql.includes("SELECT c.*") ? [{ id: "cus_shared" }] : [own] }))
  const out = { body: undefined as any, json: (body: any) => { out.body = body; return out } }
  const req = { seller_context: { seller_id: "sel_a" }, params: { id: "cus_shared" },
    queryConfig: { fields: ["id", "groups.*", "groups.customers.*"], pagination: { take: 20, skip: 0 } }, filterableFields: { id: ["cus_shared"] },
    scope: { resolve: (key: string) => key === "__pg_connection__" ? { raw } : { graph } } }
  await marketContextStorage.run({ market_id: "bonbeauty" } as never, () => handler(req, out))
  const customer = out.body.customer ?? out.body.customers[0]
  expect(customer.groups.map((g: any) => ({ id: g.id, name: g.name }))).toEqual([{ id: "cg_a", name: "VIP" }])
  expect(JSON.stringify(customer)).not.toMatch(/sel_b|cg_b|cus_b|gp-scg:/)
  expect(req.queryConfig.fields).toEqual(["id", "groups.*", "groups.customers.*"])
})
