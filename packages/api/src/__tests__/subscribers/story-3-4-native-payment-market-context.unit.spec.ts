/** Runda 4, R-1: rzeczywisty subscriber i hydratacja natywnego {id}.
 * Hook i nośniki są prawdziwe; atrapy zastępują wyłącznie I/O oraz workflow.
 * Worker startuje bez ALS żądania. Żaden lookup nie dostaje wyjątku od RLS.
 */
import { marketContextStorage } from "../../lib/market-context"
import { installRlsPoolHook, _resetRlsPoolHook } from "../../lib/rls-pool-hook"
import { stripePaymentAuditWorkflow } from "../../workflows/payment/stripe-payment-audit"
import { failPaymentWorkflow } from "../../workflows/payment/fail-payment"
import subscriber from "../../subscribers/stripe-payment-audit"

jest.mock("../../workflows/payment/stripe-payment-audit", () => ({
  STRIPE_PAYMENT_EVENTS: ["payment.captured", "payment.failed", "payment.refunded"],
  stripePaymentAuditWorkflow: jest.fn(),
}))
jest.mock("../../workflows/payment/fail-payment", () => ({ failPaymentWorkflow: jest.fn() }))

const markets = ["bonbeauty", "testmarketb"]
const savedEnv = { ...process.env }
beforeEach(() => {
  process.env.GP_INSTANCE_ID = "gp-test"
  jest.clearAllMocks()
  _resetRlsPoolHook()
})
afterEach(() => { process.env = { ...savedEnv }; _resetRlsPoolHook() })

function setup(paymentMarket: string | null) {
  const reads: Array<{ sql: string; bindings: readonly unknown[]; market: string; role: string }> = []
  const acquisitions: Array<string | undefined> = []
  const db = {
    client: {
      acquireConnection: async () => {
        acquisitions.push(marketContextStorage.getStore()?.market_id)
        let market: string | undefined
        let role: string | undefined
        return {
          query: async (sql: string, bindings: readonly unknown[] = []) => {
            if (sql === "SET ROLE medusa_store") role = "medusa_store"
            if (sql.includes("set_config('app.gp_market_id'")) market = bindings[0] as string
            if (!sql.includes("FROM payment p") && !sql.includes("FROM refund r") && sql !== "WORKFLOW IO") return { rows: [] }
            // Odczyt idzie przez zwrócone przez hook połączenie, po SET ROLE/GUC.
            expect(role).toBe("medusa_store")
            expect(market).toBe(marketContextStorage.getStore()?.market_id)
            expect(markets).toContain(market)
            reads.push({ sql, bindings, market: market!, role: role! })
            if (sql.includes("FROM payment p")) return { rows: market === paymentMarket ? [{
              payment_id: "pay_native", amount_minor: 4200, currency_code: "pln",
              payment_data: { id: "pi_native", payment_method_type: "card", processing_country: "PL" },
              order_id: "order_native", order_metadata: { gp: { market_id: paymentMarket } },
            }] : [] }
            if (sql.includes("FROM refund r")) return { rows: [{
              medusa_refund_id: "refund_native", refund_amount: 4200,
              refund_metadata: { stripe_refund_id: "re_native" }, reason_code: "requested_by_customer",
            }] }
            return { rows: [] }
          },
        }
      },
      releaseConnection: async (_connection: unknown) => undefined,
    },
    raw: async (sql: string, bindings: readonly unknown[] = []) => {
      const connection = await db.client.acquireConnection()
      try { return await connection.query(sql, bindings) }
      finally { await db.client.releaseConnection(connection) }
    },
  }
  installRlsPoolHook(db)
  const run = jest.fn(async () => {
    await db.raw("WORKFLOW IO")
    return { result: { event_id: "evt_native", deduplicated: false } }
  })
  jest.mocked(stripePaymentAuditWorkflow).mockReturnValue({ run } as never)
  jest.mocked(failPaymentWorkflow).mockReturnValue({ run } as never)
  const logger = { info: jest.fn(), warn: jest.fn(), error: jest.fn() }
  const container = { logger, resolve: (key: string): unknown => {
    if (key === "__pg_connection__") return db
    if (key === "logger") return logger
    if (key === "gp_market_loader") return { listActive: async () => markets }
    throw new Error(`unregistered: ${key}`)
  } }
  return { db, container, reads, acquisitions, run }
}

describe("Story 3.4 r4 R-1 — native payment subscriber before first acquire", () => {
  it("kontrola ujemna: zainstalowany hook odmawia hydratacji bez nośnika", async () => {
    const f = setup("bonbeauty")
    await expect(f.db.raw("SELECT * FROM payment p")).rejects.toMatchObject({
      error_code: "GP_RLS_MARKET_CONTEXT_REQUIRED",
    })
    expect(f.reads).toEqual([])
  })

  it.each(markets.flatMap((market) => ["payment.captured", "payment.failed", "payment.refunded"].map((event) => [market, event])))
  ("{id} hydratuje i wykonuje %s / %s wyłącznie pod hookiem", async (market, name) => {
    const f = setup(market)
    expect(marketContextStorage.getStore()).toBeUndefined()
    await subscriber({ event: { name, data: { id: "pay_native" } }, container: f.container } as never)
    expect(f.reads.filter((r) => r.sql.includes("FROM payment p")).map((r) => r.market)).toEqual(markets)
    expect(f.reads.filter((r) => r.sql.includes("FROM payment p")).every((r) => r.bindings[0] === "pay_native")).toBe(true)
    expect(f.run).toHaveBeenCalledTimes(1)
    const payload = expect.objectContaining({ payment_id: "pay_native", payment_intent_id: "pi_native", market_id: market })
    expect(f.run).toHaveBeenCalledWith(name === "payment.failed"
      ? { input: payload }
      : { input: { eventType: name, payload } })
    expect(f.reads.filter((r) => r.sql === "WORKFLOW IO").map((r) => r.market)).toEqual([market])
    if (name === "payment.refunded") {
      // Dodatkowy acquire hydratacji refundu też musi mieć nośnik.
      expect(f.reads.filter((r) => r.sql.includes("FROM refund r")).map((r) => r.market)).toEqual([market])
    }
    expect(f.acquisitions.every((m) => markets.includes(m!))).toBe(true)
    expect(marketContextStorage.getStore()).toBeUndefined()
  })

  it.each([null, "outside_roster"])("{id} bez widocznego rynku %s odmawia bez wykonania workflowu", async (market) => {
    const f = setup(market)
    await expect(subscriber({ event: { name: "payment.captured", data: { id: "pay_native" } }, container: f.container } as never))
      .rejects.toThrow("GP_SYSTEM_ROW_OUTSIDE_ROSTER")
    expect(f.run).not.toHaveBeenCalled()
    expect(f.acquisitions).toEqual(markets)
    expect(marketContextStorage.getStore()).toBeUndefined()
  })
})
