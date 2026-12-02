/** Real PostgreSQL, own schema, runtime medusa_store. Never gp_mercur_test or HTTP :9002. */
import { randomUUID } from "node:crypto"
import path from "node:path"
import knex, { type Knex } from "knex"
import { asValue } from "@medusajs/framework/awilix"
import { createMedusaContainer } from "@medusajs/framework/utils"
import { Migration20261202103000 } from "../../modules/vendor-customer-groups/migrations/Migration20261202103000"
import { ownedGroup, sellerGroupCustomers, technicalGroupName } from "../../lib/vendor-customer-groups"
import { marketContextStorage } from "../../lib/market-context"
import { GET as CUSTOMER } from "../../api/vendor/customers/[id]/route"
import { GET as CUSTOMERS } from "../../api/vendor/customers/route"
import { POST as CREATE } from "../../api/vendor/customer-groups/route"
import { POST as UPDATE } from "../../api/vendor/customer-groups/[id]/route"
import { requireMercurServerModule } from "../../lib/mercur-module-loader"
import { container as frameworkContainer } from "@medusajs/framework"
import { installRlsPoolHook } from "../../lib/rls-pool-hook"
import { declareSystemMarketIntegrationRunner } from "../../lib/system-market-hook-guard"

const schema = `s103_${randomUUID().replaceAll("-", "")}`
const a = "sel_a", b = "sel_b", other = "sel_other"
const market = "bonbeauty", otherMarket = "testmarketb"
let db: Knex
let runtimeDb: Knex
const oldInstance = process.env.GP_INSTANCE_ID
// Internal mapper used by the installed customer service; package exports hide the subpath.
const { dbErrorMapper } = require(path.join(path.dirname(require.resolve("@medusajs/utils")),
  "dal/mikro-orm/db-error-mapper.js")) as { dbErrorMapper: (error: Error) => never }
async function migrate(connection: Knex) {
  const migration = Object.create(Migration20261202103000.prototype)
  const statements: string[] = []
  migration.addSql = (sql: string) => statements.push(sql)
  await migration.up()
  for (const sql of statements) await connection.raw(sql)
}
function res() {
  const out = { statusCode: 200, body: undefined as any,
    status: (code: number) => { out.statusCode = code; return out },
    json: (body: any) => { out.body = body; return out } }
  return out
}
async function runtime<T>(marketId: string, work: (connection: Knex) => Promise<T>): Promise<T> {
  if (marketId) return marketContextStorage.run({ market_id: marketId, instance_id: process.env.GP_INSTANCE_ID } as never, () => work(runtimeDb))
  // Deliberately test the SQL policy without the acquire guard hiding an empty GUC.
  return db.transaction(async (trx) => {
    await trx.raw("SET LOCAL ROLE medusa_store")
    await trx.raw("SELECT set_config('app.gp_market_id', ?, true)", [marketId])
    return marketContextStorage.run({ market_id: marketId } as never, () => work(trx))
  })
}
/** Graph adapter only for core's customer read. Group authorization and hydration use production SQL directly. */
function container(trx: Knex) {
  const scope = createMedusaContainer()
  scope.register({
    __pg_connection__: asValue(trx),
    query: asValue({ graph: async ({ entity, filters, fields, pagination }: any) => {
      if (entity === "seller_customer") {
        return { data: await trx("seller_seller_customer_customer").where(filters).whereNull("deleted_at") }
      }
      if (entity !== "customer") throw new Error(`unexpected graph entity ${entity}`)
      // The untrusted expansion must never reach core's graph, even on a list request.
      expect(fields).not.toEqual(expect.arrayContaining([expect.stringMatching(/^\*?groups/)]))
      const q = trx("customer").whereNull("deleted_at")
      for (const [key, value] of Object.entries(filters ?? {})) {
        if (Array.isArray(value)) q.whereIn(key, value as string[])
        else q.where(key, value as Knex.Value)
      }
      const data = await q.limit(pagination?.take ?? 100).offset(pagination?.skip ?? 0)
      return { data, metadata: { count: data.length, skip: pagination?.skip ?? 0, take: pagination?.take ?? 100 } }
    } }),
    // Execute the real workflow/SDK and real INSERT; no raw/graph mock for the ownership path.
    customer: asValue({
      createCustomerGroups: async (groups: any[]) => {
        const rows: any[] = []
        try {
          for (const group of groups) rows.push(...await trx("customer_group").insert({ id: `cg_${randomUUID()}`, ...group }).returning("*"))
        } catch (error) { dbErrorMapper(error as Error) }
        return rows
      },
      listCustomerGroups: async (selector: any) => trx("customer_group").where(selector),
      updateCustomerGroups: async (selector: any, update: any) => {
        try { return await trx("customer_group").where(selector).update(update).returning("*") }
        catch (error) { dbErrorMapper(error as Error) }
      },
      deleteCustomerGroups: async (ids: string[]) => { await trx("customer_group").whereIn("id", ids).delete() },
    }),
  })
  return scope
}
function req(trx: Knex, sellerId: string, body?: any) {
  return { scope: container(trx), seller_context: { seller_id: sellerId }, auth_context: { actor_id: "member_a" },
    params: { id: "cus_shared" }, body, query: {},
    queryConfig: { fields: ["id", "email", "groups.*", "groups.customers.*", "groups.customers.groups.*"], pagination: { take: 20, skip: 0 } },
    // Core list middleware resolves the seller_customer filter into these customer ids.
    filterableFields: { id: ["cus_shared"] } } as never
}

beforeAll(async () => {
  const url = new URL(process.env.DATABASE_URL!)
  if (url.pathname !== "/gp_mercur_pg_test") throw new Error("10.3 PG requires gp_mercur_pg_test")
  process.env.GP_INSTANCE_ID ||= "gp-test"
  db = knex({ client: "pg", connection: url.toString(), searchPath: [schema, "public"], pool: { min: 0, max: 1 } })
  await db.raw(`CREATE SCHEMA ${schema}`)
  // Other suites left a six-column seller stub in public; execute core's actual seller DDL here.
  const { Migration20260324104737 } = requireMercurServerModule<any>("core", "modules", "seller", "migrations", "Migration20260324104737.js")
  const sellerMigration = Object.create(Migration20260324104737.prototype)
  const sellerStatements: string[] = []
  sellerMigration.addSql = (sql: string) => sellerStatements.push(sql)
  await sellerMigration.up()
  const sellerDdl = sellerStatements.find((sql) => /^create table if not exists "seller" /i.test(sql))
  if (!sellerDdl) throw new Error("core seller DDL missing")
  await db.raw(sellerDdl)
  for (const table of ["customer", "customer_group", "customer_group_customer", "seller_seller_customer_customer"]) {
    await db.raw(`CREATE TABLE ${schema}.${table} (LIKE public.${table} INCLUDING ALL)`)
  }
  await migrate(db)
  await db.raw(`GRANT USAGE ON SCHEMA ${schema} TO medusa_store`)
  await db.raw(`GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA ${schema} TO medusa_store`)
  await db("seller").insert([
    { id: a, name: a, handle: a, email: "a@example.invalid", currency_code: "pln", metadata: { gp: { market_id: market } } },
    { id: b, name: b, handle: b, email: "b@example.invalid", currency_code: "pln", metadata: { gp: { market_id: market } } },
    { id: other, name: other, handle: other, email: "other@example.invalid", currency_code: "pln", metadata: { gp: { market_id: otherMarket } } },
  ])
  await db("customer").insert(["cus_shared", "cus_a", "cus_b", "cus_other"].map((id) => ({ id, email: `${id}@example.invalid` })))
  const groups = [["cg_a", a, market], ["cg_b", b, market], ["cg_other", other, otherMarket],
    ["cg_unlinked", a, market], ["cg_deleted", a, market]]
  for (const [id, sellerId, marketId] of groups) {
    await db("customer_group").insert({ id, name: technicalGroupName(sellerId, id), deleted_at: id === "cg_deleted" ? new Date() : null })
    await db("gp_seller_customer_group").insert({ id: `l_${id}`, seller_id: sellerId, customer_group_id: id, market_id: marketId,
      deleted_at: id === "cg_unlinked" ? new Date() : null })
    for (const customerId of ["cus_shared", "cus_a", "cus_b", "cus_other"]) {
      await db("customer_group_customer").insert({ id: `${id}_${customerId}`, customer_group_id: id, customer_id: customerId })
    }
  }
  for (const [sellerId, customerIds] of [[a, ["cus_shared", "cus_a"]], [b, ["cus_shared", "cus_b"]], [other, ["cus_shared", "cus_other"]]] as const) {
    for (const customerId of customerIds) await db("seller_seller_customer_customer").insert({ id: `${sellerId}_${customerId}`, seller_id: sellerId, customer_id: customerId })
  }
  runtimeDb = knex({ client: "pg", connection: url.toString(), searchPath: [schema, "public"], pool: { min: 0, max: 2 } })
  installRlsPoolHook(runtimeDb as never, { info: () => {}, warn: () => {}, error: () => {} })
  frameworkContainer.register({ __pg_connection__: asValue(runtimeDb) })
  declareSystemMarketIntegrationRunner()
}, 60_000)

afterAll(async () => {
  if (oldInstance === undefined) delete process.env.GP_INSTANCE_ID
  else process.env.GP_INSTANCE_ID = oldInstance
  if (db) {
    await runtimeDb?.destroy()
    try { await db.raw(`DROP SCHEMA IF EXISTS ${schema} CASCADE`) } finally { await db.destroy() }
  }
})

it("R-1: real PG executes migration up() twice, without policy duplication", async () => {
  await db("customer_group").insert({ id: "legacy", name: "Legacy VIP", metadata: { seller_id: a } })
  try {
    await migrate(db)
    await migrate(db)
    expect(await db("customer_group").where({ id: "legacy" }).first()).toMatchObject({ name: technicalGroupName(a, "Legacy VIP"), metadata: {} })
    expect(await db("gp_seller_customer_group").where({ customer_group_id: "legacy" })).toHaveLength(1)
    expect((await db.raw("SELECT count(*)::int AS n FROM pg_policies WHERE schemaname = ? AND tablename = 'gp_seller_customer_group'", [schema])).rows[0].n).toBe(1)
  } finally { await db("customer_group").where({ id: "legacy" }).delete() }
})

it("R-3(a,c): exact ownership SQL hides foreign salon, foreign market, deleted link and deleted group", async () => {
  await runtime(market, async (trx) => {
    expect(await ownedGroup(trx, a, market, "cg_a")).toMatchObject({ id: "cg_a" })
    for (const id of ["cg_b", "cg_other", "cg_unlinked", "cg_deleted", "cg_absent"]) {
      expect(await ownedGroup(trx, a, market, id)).toBeUndefined()
    }
    expect(await ownedGroup(trx, a, otherMarket, "cg_a")).toBeUndefined()
  })
})

it.each([[a, ["cus_a", "cus_shared"]], [b, ["cus_b", "cus_shared"]]])("R-3(b): production members SQL filters salon %s", async (sellerId, expected) => {
  await runtime(market, async (trx) => {
    expect((await sellerGroupCustomers(trx, "cg_a", sellerId as string)).map((c) => c.id)).toEqual(expected)
  })
})

it("R-3: RLS read, no-market deny, cross-market WITH CHECK denial", async () => {
  for (const [marketId, expected] of [[market, ["cg_a", "cg_b", "cg_deleted"]], [otherMarket, ["cg_other"]], ["", []]] as const) {
    await runtime(marketId, async (trx) => {
      const who = (await trx.raw("SELECT current_user AS role")).rows[0].role
      expect(who).toBe("medusa_store")
      expect((await trx("gp_seller_customer_group").whereNull("deleted_at").orderBy("customer_group_id")).map((r) => r.customer_group_id)).toEqual(expected)
    })
  }
  await expect(runtime(market, async (trx) => {
    await trx("gp_seller_customer_group").insert({ id: "wrong", seller_id: a, customer_group_id: "cg_unlinked", market_id: otherMarket })
  })).rejects.toMatchObject({ code: "42501" })
})

it("R-3(d): actual create handler and SDK persist the authenticated second market", async () => {
  await runtime(otherMarket, async (trx) => {
    const out = res()
    await CREATE(req(trx, other, { name: "VIP" }), out as never)
    expect(out.statusCode).toBe(201)
    expect(out.body.customer_group.name).toBe("VIP")
    const link = await trx("gp_seller_customer_group").where({ customer_group_id: out.body.customer_group.id }).first()
    expect(link).toMatchObject({ seller_id: other, market_id: otherMarket })
  })
})

it("R-2: real PG unique conflict through core db-error-mapper is a safe 409 on create and update", async () => {
  await runtime(market, async (trx) => {
    const first = res()
    await CREATE(req(trx, a, { name: "VIP" }), first as never)
    expect(first.statusCode).toBe(201)
    for (const [handler, id] of [[CREATE, "unused"], [UPDATE, "cg_a"]] as const) {
      const request: any = req(trx, a, { name: "VIP" })
      request.params.id = id
      const out = res()
      await handler(request, out as never)
      expect(out.statusCode).toBe(409)
      expect(out.body).toEqual({ code: "DUPLICATE_ERROR", message: "Customer group with name: VIP, already exists." })
      expect(JSON.stringify(out.body)).not.toMatch(/gp-scg:|sel_a/)
    }
  })
})

it.each([["detail", CUSTOMER], ["list", CUSTOMERS]] as const)("R-5: %s shared customer returns only each salon groups and customers", async (_name, handler) => {
  for (const [sellerId, groupId, customerIds] of [[a, "cg_a", ["cus_a", "cus_shared"]], [b, "cg_b", ["cus_b", "cus_shared"]]] as const) {
    await runtime(market, async (trx) => {
      const out = res()
      await handler(req(trx, sellerId), out as never)
      const customer = out.body.customer ?? out.body.customers[0]
      expect(customer.groups.map((g: any) => [g.id, g.name])).toEqual([[groupId, groupId]])
      expect(customer.groups[0].customers.map((c: any) => c.id)).toEqual(customerIds)
      expect(JSON.stringify(customer)).not.toMatch(/gp-scg:|cus_other/)
      expect(customer.groups[0].customers.every((c: any) => !c.groups)).toBe(true)
    })
  }
})
