import { handleStateOutboxSql } from "../../../__tests__/helpers/state-event-outbox-fake"
import { createHmac } from "node:crypto"
import { POST } from "../../../api/webhooks/stripe/payment-intent/route"
import { ContainerRegistrationKeys, Modules } from "@medusajs/framework/utils"
import { marketContextStorage } from "../../market-context"

const SECRET = "whsec_refund_ingress_fixture"

function event(overrides: Record<string, unknown> = {}) {
  return {
    id: "evt_refund_ingress",
    type: "charge.refunded",
    data: { object: {
      id: "ch_refund_ingress", payment_intent: "pi_refund_ingress",
      amount: 570, amount_refunded: 570, currency: "pln",
      payment_method_details: { type: "card", card: { country: "PL" } },
      refunds: { data: [{ id: "re_refund_ingress", amount: 570, status: "succeeded" }] },
      ...overrides,
    } },
  }
}

function fixture(failAlarm = false, orderIds = ["order_refund_a"]) {
  let leased = false
  let acquired = 0
  const rows = { audit: new Set<string>(), recovery: new Set<string>(), alarms: new Set<string>() }
  let snapshot: typeof rows | undefined
  const queries: string[] = []
  const client = {
    release() { leased = false },
    async query(sql: string, values: readonly unknown[] = []) {
      queries.push(sql)
      const outbox = handleStateOutboxSql(client, sql, values)
      if (outbox) return outbox
      const result = (items: unknown[]) => ({ rows: items, rowCount: items.length })
      if (sql === "BEGIN") {
        snapshot = { audit: new Set(rows.audit), recovery: new Set(rows.recovery), alarms: new Set(rows.alarms) }
        return result([])
      }
      if (sql === "ROLLBACK") {
        if (snapshot) Object.assign(rows, snapshot)
        return result([])
      }
      if (sql === "COMMIT") return result([])
      if (sql.includes("FROM payment_session ps")) return result(orderIds.map((order_id) => ({ order_id })))
      if (sql.includes("AS sales_channel_market_id")) {
        return result([{ order_id: values[0], order_metadata: null, sales_channel_id: "sc_refund", sales_channel_market_id: "bonbeauty" }])
      }
      if (sql.includes("INSERT INTO webhook_event_processed")) {
        const key = String(values[0])
        if (rows.audit.has(key)) return result([])
        rows.audit.add(key)
        return result([{}])
      }
      if (sql.includes("SELECT id, state, entitlement_type FROM entitlement_instance")) {
        return result([{ id: "ent_" + String(values[0]), state: "ACTIVE", entitlement_type: "VOUCHER_SERVICE" }])
      }
      if (sql.includes("policy_snapshot->>'voucher_code'")) return result([{ voucher_code: null }])
      if (sql.includes("current_setting")) return result([{ instance_id: "gp-test", market_id: "bonbeauty" }])
      if (sql.includes("INSERT INTO mor_policy_dlq_entry")) {
        rows.recovery.add(String(values[0]))
        return result([{ dlq_entry_id: values[0] }])
      }
      if (sql.includes("INSERT INTO alert_delivery")) {
        if (failAlarm) throw new Error("fixture alarm store unavailable")
        rows.alarms.add(String(values[0]))
        return result([{ alert_id: values[0] }])
      }
      if (sql.includes("set_config") || sql.includes("UPDATE webhook_event_processed")) return result([{}])
      throw new Error("unexpected fixture query")
    },
  }
  const scope = {
    resolve(key: string): unknown {
      if (key === ContainerRegistrationKeys.PG_CONNECTION) return {
        async connect() {
          expect(leased).toBe(false)
          expect(marketContextStorage.getStore()).toMatchObject({ instance_id: "gp-test", market_id: "bonbeauty" })
          leased = true
          acquired++
          return client
        },
      }
      if (key === "logger") return { info() {}, warn() {}, error() {} }
      if (key === "gp_market_loader") return { listActive: async () => ["bonbeauty"] }
      if (key === Modules.EVENT_BUS) return { emit: async () => undefined }
      throw new Error("unexpected scope key")
    },
  }
  return { scope, rows, queries, acquired: () => acquired }
}

async function post(f: ReturnType<typeof fixture>, input = event(), valid = true) {
  const body = JSON.stringify(input)
  const timestamp = Math.floor(Date.now() / 1000)
  const hash = createHmac("sha256", valid ? SECRET : "wrong")
    .update(Buffer.from(timestamp + "." + body)).digest("hex")
  const req = { scope: f.scope, rawBody: Buffer.from(body), headers: { "stripe-signature": "t=" + timestamp + ",v1=" + hash } }
  const res = {
    statusCode: 0, body: {} as Record<string, unknown>,
    status(code: number) { this.statusCode = code; return this },
    json(value: Record<string, unknown>) { this.body = value },
  }
  await POST(req as never, res as never)
  return res
}

beforeEach(() => {
  process.env.STRIPE_WEBHOOK_SECRET = SECRET
  process.env.GP_INSTANCE_ID = "gp-test"
})

describe("Story 5.1 AC4 — podpisany HTTP charge.refunded przechodzi przez recovery", () => {
  it("KU-63.4: pełny zwrot bez mostu ⇒ HTTP 200 po zapisie recovery i trwałego alarmu", async () => {
    const f = fixture()
    const response = await post(f)
    expect(response.statusCode).toBe(200)
    expect(response.body).toMatchObject({ received: true, refund_processed: true, recovery_count: 1 })
    expect(f.rows.recovery.size).toBe(1)
    expect(f.rows.alarms.size).toBe(1)
    expect(f.acquired()).toBe(2)
    expect(f.queries.some((sql) => /INSERT INTO voucher|UPDATE entitlement_instance/.test(sql))).toBe(false)
  })

  it("awaria trwałego alarmu ⇒ HTTP 500, rollback recovery i możliwość retry Stripe", async () => {
    const f = fixture(true)
    expect((await post(f)).statusCode).toBe(500)
    expect(f.rows.recovery.size).toBe(0)
    expect(f.rows.audit.size).toBe(0)
  })

  it("błędny podpis ⇒ HTTP 400 i zero acquire", async () => {
    const f = fixture()
    expect((await post(f, event(), false)).statusCode).toBe(400)
    expect(f.acquired()).toBe(0)
  })

  it("brak writera trwałego recovery daje 500, bez anulowania całych uprawnień", async () => {
    const f = fixture()
    const response = await post(f, event({ amount_refunded: 150 }))
    expect(response.statusCode).toBe(500)
    expect(response.body.reason).toBe("refund_recovery_store_unavailable")
    expect(f.acquired()).toBe(0)
  })

  it("wspólny event dla N zamówień ma osobny dedup per jednostka, powtórka nie mnoży recovery", async () => {
    const f = fixture(false, ["order_refund_a", "order_refund_b"])
    expect((await post(f)).statusCode).toBe(200)
    expect(f.rows.recovery.size).toBe(2)
    expect(f.rows.audit.size).toBe(2)
    expect((await post(f)).statusCode).toBe(200)
    expect(f.rows.recovery.size).toBe(2)
    expect(f.rows.alarms.size).toBe(2)
  })

  it("niekanoniczne event.id ⇒ HTTP 400 przed zapytaniem do bazy", async () => {
    const f = fixture()
    const response = await post(f, { ...event(), id: " evt_refund_ingress " })
    expect(response.statusCode).toBe(400)
    expect(response.body.reason).toBe("stripe_event_id_invalid")
    expect(f.acquired()).toBe(0)
  })
})
