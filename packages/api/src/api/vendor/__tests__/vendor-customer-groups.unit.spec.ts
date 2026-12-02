import { wrapWithPoliciesCheck } from "@medusajs/framework/http"
import { marketContextStorage } from "../../../lib/market-context"
import { VENDOR_PANEL_ROUTE_POLICIES } from "../../../lib/vendor-panel-route"
import { technicalGroupName } from "../../../lib/vendor-customer-groups"

jest.mock("../../../lib/http-market-context", () => ({
  ...jest.requireActual("../../../lib/http-market-context"),
  resolveSellerMarketId: async (_db: unknown, seller: string) => seller === "sel_a" ? "bonbeauty" : "testmarketb",
}))
const create = jest.fn()
jest.mock("../../../workflows/customer-groups/create-vendor-customer-group", () => ({
  createVendorCustomerGroupWorkflow: () => ({ run: create }),
}))
const update = jest.fn()
const remove = jest.fn()
const batch = jest.fn()
jest.mock("@medusajs/core-flows", () => ({
  updateCustomerGroupsWorkflow: () => ({ run: update }),
  deleteCustomerGroupsWorkflow: () => ({ run: remove }),
  linkCustomersToCustomerGroupWorkflow: () => ({ run: batch }),
}))
import * as list from "../customer-groups/route"
import * as detail from "../customer-groups/[id]/route"
import * as customers from "../customer-groups/[id]/customers/route"

const methods = [["GET", detail.GET], ["POST", detail.POST], ["DELETE", detail.DELETE], ["CUSTOMERS", customers.POST]] as const
const group = { id: "cg_a", name: technicalGroupName("sel_a", "VIP"), metadata: {} }
function res() {
  const r = { statusCode: 200, body: undefined as any, status: (n: number) => { r.statusCode = n; return r }, json: (b: any) => { r.body = b; return r } }
  return r
}
function request(id = "cg_a", seller = "sel_a", body: unknown = { name: "Regular" }) {
  // Relational fake: metadata can never authorize; SQL must use seller AND market.
  const raw = jest.fn(async (sql: string, args: unknown[]) => {
    if (sql.includes("SELECT c.*")) return { rows: [{ id: "cus_a" }] }
    expect(sql).toMatch(/JOIN gp_seller_customer_group/)
    expect(sql).toMatch(/l.seller_id = \? AND l.market_id = \?/)
    expect(sql).not.toMatch(/metadata.*seller_id/)
    return { rows: args[0] === "sel_a" && args[1] === "bonbeauty" && args[2] === "cg_a" ? [group] : [] }
  })
  const graph = jest.fn(async ({ entity }: any) => ({ data: entity === "seller_customer" ? [{ customer_id: "cus_a" }] : [{ customers: [{ id: "cus_a" }, { id: "cus_foreign" }] }] }))
  return { seller_context: { seller_id: seller }, params: { id }, body, query: {}, auth_context: { actor_id: "mem_a" },
    scope: { resolve: (key: string) => key === "__pg_connection__" ? { raw } : { graph } }, raw, graph }
}
const run = (fn: any, req: any, out: any, market = "bonbeauty") =>
  marketContextStorage.run({ market_id: market } as never, () => fn(req, out))

beforeEach(() => {
  jest.clearAllMocks()
  update.mockImplementation(async ({ input }) => ({ result: [{ ...group, ...input.update }] }))
  remove.mockResolvedValue({})
  batch.mockResolvedValue({})
})

describe("10.3 r4 — duplicate errors use only the display name", () => {
  it.each([["create", list.POST, create], ["update", detail.POST, update]] as const)("%s duplicate never exposes technical name or seller id", async (_name, handler, workflow) => {
    for (const type of ["duplicate_error", "invalid_data"]) {
      workflow.mockRejectedValue({ type, message: `Customer group with name: ${technicalGroupName("sel_a", "VIP")}, already exists.` })
      const out = res()
      await run(handler, request("cg_a", "sel_a", { name: "VIP" }), out)
      expect(out.statusCode).toBe(409)
      expect(out.body).toEqual({ code: "DUPLICATE_ERROR", message: "Customer group with name: VIP, already exists." })
      expect(JSON.stringify(out.body)).not.toMatch(/gp-scg:|sel_a/)
    }
  })
  it("unrelated workflow failure still propagates", async () => {
    create.mockRejectedValue(new Error("unavailable"))
    await expect(run(list.POST, request(), res())).rejects.toThrow("unavailable")
  })
})

describe("10.3 r3 — group ownership is a GP link", () => {
  it.each(methods)("%s: foreign and absent group have identical 404 and no workflow/graph access", async (_name, handler) => {
    for (const id of ["cg_foreign", "cg_nonexistent"]) {
      const req = request(id)
      const out = res()
      await run(handler, req, out)
      expect(out.statusCode).toBe(404)
      expect(out.body).toEqual({ code: "NOT_FOUND", message: "Customer group not found" })
      expect(req.graph).not.toHaveBeenCalled()
    }
    expect(update).not.toHaveBeenCalled()
    expect(remove).not.toHaveBeenCalled()
    expect(batch).not.toHaveBeenCalled()
  })
  it.each(methods)("%s: own group requested as seller B stays invisible", async (_name, handler) => {
    const req = request("cg_a", "sel_b")
    const out = res()
    await run(handler, req, out, "testmarketb")
    expect(out.statusCode).toBe(404)
    expect(req.graph).not.toHaveBeenCalled()
  })
  it.each(methods)("%s: foreign market refused before lookup", async (_name, handler) => {
    const req = request("cg_a", "sel_b")
    const out = res()
    await run(handler, req, out)
    expect(out.statusCode).toBe(409)
    expect(req.raw).not.toHaveBeenCalled()
  })
  it("detail returns display label and customers", async () => {
    const out = res()
    await run(detail.GET, request(), out)
    expect(out.body.customer_group).toMatchObject({ id: "cg_a", name: "VIP", customers: [{ id: "cus_a" }] })
  })
  it("update keeps technical seller namespace, strips forged ownership and displays the label", async () => {
    const out = res()
    await run(detail.POST, request("cg_a", "sel_a", { name: " VIP2 ", metadata: { seller_id: "sel_b", note: "x" } }), out)
    expect(update).toHaveBeenCalledWith({ input: { selector: { id: "cg_a" }, update: { name: technicalGroupName("sel_a", "VIP2"), metadata: { note: "x" } } } })
    expect(out.body.customer_group.name).toBe("VIP2")
  })
  it("delete invokes core only for the owned group", async () => {
    const out = res()
    await run(detail.DELETE, request(), out)
    expect(remove).toHaveBeenCalledWith({ input: { ids: ["cg_a"] } })
    expect(out.body).toMatchObject({ id: "cg_a", deleted: true })
  })
  it.each(["add", "remove"])("%s customers requires the seller_customer link", async (operation) => {
    const out = res()
    const req = request("cg_a", "sel_a", { [operation]: ["cus_a"] })
    await run(customers.POST, req, out)
    expect(req.graph).toHaveBeenCalledWith({ entity: "seller_customer", fields: ["customer_id"], filters: { seller_id: "sel_a", customer_id: ["cus_a"] } })
    expect(batch).toHaveBeenCalledWith({ input: { id: "cg_a", add: operation === "add" ? ["cus_a"] : [], remove: operation === "remove" ? ["cus_a"] : [] } })
  })
  it.each(["add", "remove"])("%s refuses foreign and missing customer with the same 404 and no write", async (operation) => {
    for (const customerId of ["cus_foreign", "cus_absent"]) {
      const out = res()
      await run(customers.POST, request("cg_a", "sel_a", { [operation]: [customerId] }), out)
      expect(out.statusCode).toBe(404)
      expect(out.body).toEqual({ code: "NOT_FOUND", message: "Customer not found" })
    }
    expect(batch).not.toHaveBeenCalled()
  })
  it.each([null, {}, { add: "cus_a" }, { remove: [4] }])("invalid batch %j gives 400", async (body) => {
    const out = res()
    await run(customers.POST, request("cg_a", "sel_a", body), out)
    expect(out.statusCode).toBe(400)
    expect(batch).not.toHaveBeenCalled()
  })
  it.each([
    ["GET", "/vendor/customer-groups/:id", "read"],
    ["POST", "/vendor/customer-groups/:id", "update"],
    ["DELETE", "/vendor/customer-groups/:id", "update"],
    ["POST", "/vendor/customer-groups/:id/customers", "update"],
  ])("%s %s enforces core seller:%s policy", async (method, matcher, operation) => {
    const policy = VENDOR_PANEL_ROUTE_POLICIES.find((p) => p.method === method && p.matcher === matcher)!.policies
    expect(policy).toEqual([{ resource: "seller", operation }])
    const handler = jest.fn()
    const next = jest.fn()
    const req = { auth_context: { app_metadata: { roles: [] } }, scope: { resolve: () => ({ isFeatureEnabled: () => true }) } }
    await wrapWithPoliciesCheck(handler as never, policy as never)(req as never, {} as never, next)
    expect(handler).not.toHaveBeenCalled()
    expect(next).toHaveBeenCalledWith(expect.objectContaining({ type: "forbidden" }))
  })
})

// Unit tests own the instance fixture; no ignored .env dependency.
beforeAll(() => { process.env.GP_INSTANCE_ID ||= "gp-unit-test" })
