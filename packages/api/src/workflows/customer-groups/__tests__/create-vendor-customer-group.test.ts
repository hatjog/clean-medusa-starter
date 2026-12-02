import { createMedusaContainer } from "@medusajs/framework/utils"
import { asValue } from "@medusajs/framework/awilix"
import { marketContextStorage } from "../../../lib/market-context"
import { createVendorCustomerGroupWorkflow } from "../create-vendor-customer-group"

describe("10.3 r3 — creation and link saga", () => {
  const create = jest.fn(async (groups) => groups.map((group: any) => ({ id: "cg_a", ...group })))
  const remove = jest.fn(async () => {})
  const raw = jest.fn(async () => ({ rows: [] }))
  function container() {
    const c = createMedusaContainer()
    c.register({
      customer: asValue({ createCustomerGroups: create, deleteCustomerGroups: remove }),
      __pg_connection__: asValue({ raw }),
    })
    return c
  }
  beforeEach(() => { jest.clearAllMocks(); raw.mockResolvedValue({ rows: [] }) })
  const input = { sellerId: "sel_a", marketId: "bonbeauty", name: "gp-scg:5:sel_a:VIP", metadata: {} }
  const run = () => marketContextStorage.run({ market_id: "bonbeauty" } as never,
    () => createVendorCustomerGroupWorkflow(container()).run({ input, throwOnError: true }))
  it("real SDK/core workflow creates group and writes the authenticated seller-market link", async () => {
    const { result } = await run()
    expect(result.id).toBe("cg_a")
    expect(raw).toHaveBeenCalledWith(expect.stringContaining("INSERT INTO gp_seller_customer_group"),
      [expect.stringMatching(/^gpscg_/), "sel_a", "cg_a", "bonbeauty"])
  })
  it("failed link compensates the real core creation step, leaving no orphan group", async () => {
    raw.mockRejectedValue(new Error("link unavailable"))
    await expect(run()).rejects.toMatchObject({ message: "link unavailable" })
    expect(remove).toHaveBeenCalledWith(["cg_a"])
  })
})

// Unit tests own the instance fixture; no ignored .env dependency.
beforeAll(() => { process.env.GP_INSTANCE_ID ||= "gp-unit-test" })
