import knex from "knex"
import { createHmac } from "node:crypto"
import { ContainerRegistrationKeys, Modules } from "@medusajs/framework/utils"
import { POST } from "../../../api/webhooks/stripe/payment-intent/route"
import { installRlsPoolHook, _resetRlsPoolHook, RlsMarketContextRequiredError } from "../../rls-pool-hook"
import { REFUND_INGRESS_RECOVERY_SQL } from "../refund-ingress-recovery-sql"

const secret = "whsec_refund_r2_fixture"
function event(overrides: Record<string, unknown> = {}) {
  return { id: "evt_r2", type: "charge.refunded", created: 1795900000,
    data: { object: { id: "ch_r2", payment_intent: "pi_r2", amount: 570,
      amount_refunded: 570, currency: "pln", refunds: { data: [{ id: "re_r2" }] }, ...overrides } } }
}

function harness(options: { noOrder?: boolean; outside?: boolean; failStore?: boolean } = {}) {
  const db = knex({ client: "pg" })
  const rows = new Map<string, any>(), alerts = new Map<string, any>(), queries: string[] = []
  const emit = jest.fn()
  const driver = { query: jest.fn((sql: any, ...args: any[]) => {
    const query = typeof sql === "string" ? { text: sql, values: args[0] } : sql
    const text = query.text as string, values = query.values ?? []
    queries.push(text)
    let result: any = { command: "SELECT", rows: [], rowCount: 0 }
    let error: Error | null = null
    if (text.includes("INSERT INTO mor_policy_dlq_entry")) {
      if (options.failStore) error = new Error("alarm write failed; whole statement rolled back")
      else {
        rows.set(values[0], { instance_id: values[1], market_id: null, reason: values[4], payload_ref: JSON.parse(values[5]) })
        if (text.includes("INSERT INTO alert_delivery")) alerts.set(values[7], values[0])
        result = { command: "INSERT", rows: [], rowCount: 1 }
      }
    } else if (text.includes("FROM payment_session ps") && !options.noOrder) {
      result.rows = [{ order_id: "order_r2" }]
    } else if (text.includes("AS sales_channel_market_id")) {
      result.rows = [{ order_id: "order_r2", order_metadata: null, sales_channel_id: "sc_r2", sales_channel_market_id: options.outside ? "outside" : "bonbeauty" }]
    }
    const cb = args.find(arg => typeof arg === "function")
    if (cb) { cb(error, result); return }
    return error ? Promise.reject(error) : Promise.resolve(result)
  }), end: jest.fn() }
  db.client.acquireConnection = async () => driver as any
  db.client.releaseConnection = jest.fn(async () => {})
  db.client.destroyRawConnection = jest.fn()
  installRlsPoolHook(db)
  const scope = { resolve: (key: string): unknown => {
    if (key === ContainerRegistrationKeys.PG_CONNECTION) return db
    if (key === "gp_market_loader") return { listActive: async () => ["bonbeauty"] }
    if (key === Modules.EVENT_BUS) return { emit }
    if (key === "logger") return { info() {}, warn() {}, error() {} }
    throw new Error("unexpected scope key: " + key)
  } }
  return { db, scope, rows, alerts, queries, emit }
}

async function post(h: ReturnType<typeof harness>, input: ReturnType<typeof event>) {
  const body = JSON.stringify(input), timestamp = Math.floor(Date.now() / 1000)
  const digest = createHmac("sha256", secret).update(timestamp + "." + body).digest("hex")
  const res = { statusCode: 0, body: {} as any,
    status(code: number) { this.statusCode = code; return this }, json(value: unknown) { this.body = value } }
  await POST({ scope: h.scope, rawBody: Buffer.from(body), headers: { "stripe-signature": `t=${timestamp},v1=${digest}` } } as never, res as never)
  return res
}

beforeEach(() => { _resetRlsPoolHook(); process.env.GP_INSTANCE_ID = "gp-test"; process.env.STRIPE_WEBHOOK_SECRET = secret })

describe("Story 5.1 r2 PO43 — signed refusal → atomic existing DLQ/alert under hook", () => {
  it.each([
    ["partial_refund_unsupported", { amount_refunded: 150 }, {}],
    ["refund_amount_invalid", { amount_refunded: 571 }, {}],
    ["refund_amount_or_currency_invalid", { amount_refunded: 1.5 }, {}],
    ["refund_amount_or_currency_invalid", { currency: "XXX" }, {}],
    ["refund_currency_missing", { currency: null }, {}],
    ["refund_link_unresolved", {}, { noOrder: true }],
    ["refund_market_outside_roster", {}, { outside: true }],
  ] as const)("%s ⇒ 200 + row + alarm, zero entitlement mutation", async (reason, overrides, options) => {
    const h = harness(options)
    const input = event(overrides)
    const response = await post(h, input)
    expect(response.statusCode).toBe(200)
    expect(response.body).toMatchObject({ reason, recovery_recorded: true, refund_processed: false })
    expect(h.rows.size).toBe(1)
    expect(h.alerts.size).toBe(1)
    expect([...h.alerts.values()]).toEqual([...h.rows.keys()])
    expect([...h.rows.values()][0]).toMatchObject({ instance_id: "gp-test", market_id: null, reason,
      payload_ref: { reason, stripe_event_id: "evt_r2", payment_intent_id: "pi_r2", charge_id: "ch_r2", refund_ids: ["re_r2"] } })
    if (reason === "refund_link_unresolved") {
      expect([...h.rows.values()][0].payload_ref).toMatchObject({ amount_minor: 570, currency: "PLN" })
      expect(response.body).toMatchObject({ received: true, refund_processed: false, recovery_recorded: true })
    }
    expect(h.queries.some(sql => /UPDATE entitlement_instance|INSERT INTO voucher|webhook_event_processed/.test(sql))).toBe(false)
    expect(h.emit).not.toHaveBeenCalled()
    await post(h, input)
    expect(h.rows.size).toBe(1)
    expect(h.alerts.size).toBe(1)
    await expect(h.db.client.acquireConnection()).rejects.toBeInstanceOf(RlsMarketContextRequiredError)
  })

  it("failure of the atomic recovery/alarm statement is retryable 500", async () => {
    const h = harness({ failStore: true })
    expect((await post(h, event({ amount_refunded: 150 }))).statusCode).toBe(500)
    expect(h.rows.size).toBe(0)
    expect(h.alerts.size).toBe(0)
  })

  it("the named exception refuses modified SQL and second acquisition", async () => {
    for (const mode of ["sql", "acquire"]) {
      const h = harness(), client = h.db.client as any, original = client._query
      client._query = function(connection: unknown, query: any) {
        if (mode === "acquire") return client.acquireConnection()
        return original.call(this, connection, { ...query, sql: "SELECT * FROM entitlement_instance" })
      }
      expect((await post(h, event({ amount_refunded: 150 }))).statusCode).toBe(500)
      expect(h.rows.size).toBe(0)
      expect(h.queries.some(sql => sql === "SELECT * FROM entitlement_instance")).toBe(false)
    }
  })

  it("the exception statement has no RETURNING, domain read or entitlement write", () => {
    expect(REFUND_INGRESS_RECOVERY_SQL).not.toMatch(/RETURNING|entitlement_instance|FROM\s+(?!input\b|scoped\b)\w+/i)
  })
})
