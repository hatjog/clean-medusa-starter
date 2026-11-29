/** Story 3.5 R-24: entrypointy z prawdziwym hookiem; atrapy wyłącznie I/O.
 * Worker Redis/BullMQ: test nie ustanawia ALS żądania. Każde I/O acquire'uje
 * połączenie przez installRlsPoolHook; brak nośnika oznacza realną odmowę.
 */
import { Modules } from "@medusajs/framework/utils"
import { marketContextStorage } from "../../lib/market-context"
import { installRlsPoolHook, _resetRlsPoolHook } from "../../lib/rls-pool-hook"
import { _resetRingBuffer, getRingBuffer } from "../../lib/alert-emit"
import { evaluateAlerts } from "../../lib/alert-evaluator"
import { stripePaymentAuditWorkflow } from "../../workflows/payment/stripe-payment-audit"
import alertEvaluatorCron from "../../jobs/alert-evaluator-cron"
import magicLinkRevocationCleanup from "../../jobs/magic-link-revocation-cleanup"
import auditHashChainValidate, { AUDIT_TABLES_TO_VALIDATE } from "../../jobs/audit-hash-chain-validate"
import canaryBaselineRolling from "../../jobs/canary-baseline-rolling"
import { CANARY_METRIC_NAMES } from "../../lib/instrumentation/posthog-canary"
import stripePaymentAudit from "../../subscribers/stripe-payment-audit"
import voucherConsentRecorded from "../../subscribers/voucher-consent-recorded"
import voucherWithdrawalImmediate from "../../subscribers/voucher-withdrawal-immediate"
import voucherAppointmentConfirmedDelivery from "../../subscribers/voucher-appointment-confirmed-delivery"
import voucherWalletInvalidation, { resetVoucherWalletInvalidationStateForTests } from "../../subscribers/voucher-wallet-invalidation"

jest.mock("../../lib/alert-evaluator", () => ({ evaluateAlerts: jest.fn() }))
jest.mock("../../workflows/payment/stripe-payment-audit", () => ({
  STRIPE_PAYMENT_EVENTS: ["payment.captured", "payment.failed", "payment.refunded"],
  stripePaymentAuditWorkflow: jest.fn(),
}))
jest.mock("../../workflows/payment/fail-payment", () => ({ failPaymentWorkflow: jest.fn() }))
const markets = ["market_a", "market_b"]
const log = () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn() })
type Io = { sql: string; bindings: readonly unknown[]; market: string | undefined }
function hookedDb(answer: (sql: string, bindings: readonly unknown[]) => unknown = () => ({ rows: [] })) {
  const seen: Io[] = []
  const db = Object.assign((table: string) => ({
    whereRaw: (_where: string) => ({ delete: () => io(`DELETE FROM ${table}`, []).then(() => 2) }),
    insert: (row: unknown) => io(`INSERT INTO ${table}`, [row]),
  }), {
    client: {
      acquireConnection: async () => ({ query: async (_sql: string) => ({ rows: [] }) }),
      releaseConnection: async (_connection: unknown) => undefined,
    },
    raw: (sql: string, bindings: readonly unknown[] = []) => io(sql, bindings),
  })
  async function io(sql: string, bindings: readonly unknown[]) {
    const connection = await db.client.acquireConnection()
    try {
      seen.push({ sql, bindings, market: marketContextStorage.getStore()?.market_id })
      return answer(sql, bindings)
    } finally {
      await db.client.releaseConnection(connection)
    }
  }
  installRlsPoolHook(db)
  return { db, seen, io }
}
function scope(db: unknown, entries: Record<string, unknown> = {}) {
  const logger = log()
  return { logger, resolve: (key: string): unknown => {
    if (key === "__pg_connection__") return db
    if (key === "logger") return logger
    if (key === "gp_market_loader") return { listActive: async () => markets }
    if (key in entries) return entries[key]
    throw new Error(`not registered: ${key}`)
  } }
}
const env = { ...process.env }
beforeEach(() => {
  process.env.GP_INSTANCE_ID = "gp-test"
  process.env.VOUCHER_PDF_HMAC_SECRET = "test-only-story-3-5-signing-key"
  jest.clearAllMocks()
  _resetRlsPoolHook()
  _resetRingBuffer()
  resetVoucherWalletInvalidationStateForTests()
})
afterEach(() => { process.env = { ...env }; _resetRlsPoolHook() })

describe("Story 3.5 R-24 — joby przez entrypoint pod hookiem", () => {
  it("hook rzeczywiście odmawia acquire bez kontekstu", async () => {
    const { db, seen } = hookedDb()
    await expect(db.raw("SELECT 1")).rejects.toMatchObject({ error_code: "GP_RLS_MARKET_CONTEXT_REQUIRED" })
    expect(seen).toEqual([])
  })
  it("alert-evaluator-cron wykonuje jeden tick i zapis heartbeat w rynku kotwicy", async () => {
    const { db, seen, io } = hookedDb()
    jest.mocked(evaluateAlerts).mockImplementation(async () => {
      await io("SELECT alert metrics", [])
      return { firing: [], computed_at: new Date().toISOString() } as never
    })
    await alertEvaluatorCron(scope(db) as never)
    expect(evaluateAlerts).toHaveBeenCalledTimes(1)
    expect(seen.map((s) => s.market)).toEqual(["market_a", "market_a"])
    expect(seen[1].sql).toContain("operator_alert_evaluator_tick_history")
    expect((seen[1].bindings[0] as { status: string }).status).toBe("pass")
    expect(marketContextStorage.getStore()).toBeUndefined()
  })
  it("magic-link-revocation-cleanup usuwa oba zbiory tylko raz, w rynku kotwicy", async () => {
    const { db, seen } = hookedDb()
    await magicLinkRevocationCleanup(scope(db) as never)
    expect(seen).toEqual([
      { sql: "DELETE FROM magic_link_revocation", bindings: [], market: "market_a" },
      { sql: "DELETE FROM magic_link_issued", bindings: [], market: "market_a" },
    ])
  })
  it("audit-hash-chain-validate odczytuje shardy wyłącznie rynku przebiegu", async () => {
    const { db, seen } = hookedDb((sql) => sql.includes("SELECT DISTINCT market_id")
      ? { rows: markets.map((market_id) => ({ market_id, hour_bucket: "2026-11-28T10:00:00Z" })) }
      : { rows: [] })
    await auditHashChainValidate(scope(db) as never)
    const loads = seen.filter((s) => s.sql.includes("SELECT id, prev_row_hash"))
    expect(loads).toHaveLength(markets.length * AUDIT_TABLES_TO_VALIDATE.length)
    expect(new Set(loads.map((s) => s.market))).toEqual(new Set(markets))
    for (const load of loads) expect(load.bindings[0]).toBe(load.market)
    expect(seen.every((s) => markets.includes(s.market!))).toBe(true)
  })
  it("canary-baseline-rolling zapisuje metryki tylko we własnym rynku przebiegu", async () => {
    const { db, seen } = hookedDb((sql) => {
      if (sql.includes("SELECT DISTINCT market_id")) return { rows: markets.map((market_id) => ({ market_id })) }
      if (sql.includes("percentile_disc")) return { rows: [{ p50: 1, p95: 2, p99: 3, sample_n: 4 }] }
      return { rows: [] }
    })
    await canaryBaselineRolling(scope(db) as never)
    const writes = seen.filter((s) => s.sql.includes("INSERT INTO canary_baseline_rolling"))
    expect(writes).toHaveLength(markets.length * CANARY_METRIC_NAMES.length)
    expect(new Set(writes.map((s) => s.market))).toEqual(new Set(markets))
    for (const write of writes) expect(write.bindings[0]).toBe(write.market)
    expect(seen.every((s) => markets.includes(s.market!))).toBe(true)
  })
})

describe("Story 3.5 R-24 — subscribery voucherów w workerze bez ALS żądania", () => {
  const payload = {
    market_id: "market_b", outcome: "granted", request_id: "req_1", order_id: "order_1",
    consent_audit_id: "consent_1", recipient_pii_id: "recipient_1", delivery_decision_id: "delivery_1",
  }
  it.each([
    ["consent-recorded", voucherConsentRecorded, "executeDeliveryStep"],
    ["withdrawal-immediate", voucherWithdrawalImmediate, "recordWithdrawalTransaction"],
  ] as const)("%s wykonuje zapis w rynku payloadu i propaguje błąd I/O", async (_name, subscriber, method) => {
    const { db, io, seen } = hookedDb()
    const failure = new Error("persistence failed")
    let fail = false
    const write = jest.fn(async () => {
      await io(`WRITE ${method}`, [])
      if (fail) throw failure
      return { outcome: "dispatched", in_flight_dispatch_aborted: true, latency_ms: 1 }
    })
    const container = scope(db, { voucher_pii: { [method]: write } })
    expect(marketContextStorage.getStore()).toBeUndefined()
    await subscriber({ event: { name: "gp.voucher.test.v1", data: payload }, container } as never)
    expect(seen.map((s) => s.market)).toEqual(["market_b"])
    expect(write).toHaveBeenCalledWith(expect.objectContaining({ market_id: "market_b" }))
    fail = true
    await expect(subscriber({ event: { name: "gp.voucher.test.v1", data: payload }, container } as never)).rejects.toBe(failure)
    expect(seen.map((s) => s.market)).toEqual(["market_b", "market_b"])
  })
  it.each([
    ["consent-recorded", voucherConsentRecorded, "executeDeliveryStep"],
    ["withdrawal-immediate", voucherWithdrawalImmediate, "recordWithdrawalTransaction"],
  ] as const)("%s bez rynku odmawia przed zapisem", async (_name, subscriber, method) => {
    const { db } = hookedDb()
    const write = jest.fn()
    await expect(subscriber({
      event: { data: { ...payload, market_id: undefined } },
      container: scope(db, { voucher_pii: { [method]: write } }),
    } as never)).rejects.toMatchObject({ error_code: "GP_SYSTEM_MARKET_CONTEXT_DENIED" })
    expect(write).not.toHaveBeenCalled()
  })
  it("wallet-invalidation wywołuje providera i publikuje audyt w rynku payloadu", async () => {
    const { db, io, seen } = hookedDb()
    const invalidatePass = jest.fn(async () => { await io("INVALIDATE PASS", []); return { audit_event: {} } })
    const emit = jest.fn(async () => { await io("EMIT AUDIT", []) })
    await voucherWalletInvalidation({
      event: { name: "entitlement_instance.revoked", data: { market_id: "market_b", entitlement_instance_id: "ent_1" } },
      container: scope(db, { wallet_pass_facade: { invalidatePass }, event_bus: { emit } }),
    } as never)
    expect(invalidatePass).toHaveBeenCalledWith("ent_1", "google", "revoked")
    expect(emit).toHaveBeenCalledWith(expect.objectContaining({ data: expect.objectContaining({ outcome: "invalidated", market_id: "market_b" }) }))
    expect(seen.map((s) => s.market)).toEqual(["market_b", "market_b"])
  })
  it("wallet-invalidation bez rynku odmawia przed providerem", async () => {
    const { db } = hookedDb()
    const invalidatePass = jest.fn()
    await expect(voucherWalletInvalidation({
      event: { name: "entitlement_instance.revoked", data: { entitlement_instance_id: "ent_1" } },
      container: scope(db, { wallet_pass_facade: { invalidatePass } }),
    } as never)).rejects.toMatchObject({ error_code: "GP_SYSTEM_MARKET_CONTEXT_DENIED" })
    expect(invalidatePass).not.toHaveBeenCalled()
  })
  function appointment() {
    const { db, io, seen } = hookedDb(() => ({ rows: [{ locales: { default: "pl", supported: ["pl"] } }] }))
    const findAppointmentConfirmationDeliverySource = jest.fn(async () => {
      await io("READ APPOINTMENT SOURCE", [])
      return { buyer_email: "buyer@example.com", buyer_locale: "pl", market_id: "market_b", salon_name: "Salon" }
    })
    const createNotifications = jest.fn(async () => { await io("NOTIFY", []); return { id: "notification_1" } })
    const store = jest.fn(async () => { await io("STORE ICS", []); return {} })
    return {
      container: scope(db, {
        voucher: { findAppointmentConfirmationDeliverySource },
        [Modules.NOTIFICATION]: { createNotifications }, voucher_pdf_storage: { store },
      }),
      seen, createNotifications, store, findAppointmentConfirmationDeliverySource,
    }
  }
  const appointmentData = {
    scope: { market_id: "market_b", instance_id: "gp-test" },
    payload: { entitlement_instance_id: "ent_1", vendor_id: "vendor_1", location_id: "location_1", service_name: "Masaż",
      starts_at: "2026-12-28T10:00:00Z", ends_at: "2026-12-28T11:00:00Z", timezone: "Europe/Warsaw", confirmation_source: "vendor" },
  }
  it("appointment-confirmed-delivery odczytuje, tworzy ICS i wysyła mail w rynku koperty", async () => {
    const built = appointment()
    await voucherAppointmentConfirmedDelivery({ event: { data: appointmentData }, container: built.container } as never)
    expect(built.findAppointmentConfirmationDeliverySource).toHaveBeenCalledWith("ent_1")
    expect(built.store).toHaveBeenCalledTimes(1)
    expect(built.createNotifications).toHaveBeenCalledTimes(1)
    expect(built.seen.map((s) => s.market)).toEqual(["market_b", "market_b", "market_b", "market_b"])
  })
  it("appointment-confirmed-delivery bez rynku koperty odmawia przed odczytem", async () => {
    const built = appointment()
    await expect(voucherAppointmentConfirmedDelivery({
      event: { data: { payload: appointmentData.payload } }, container: built.container,
    } as never)).rejects.toMatchObject({ error_code: "GP_SYSTEM_MARKET_CONTEXT_DENIED" })
    expect(built.findAppointmentConfirmationDeliverySource).not.toHaveBeenCalled()
    expect(built.createNotifications).not.toHaveBeenCalled()
  })
})

describe("Story 3.5 R-24 — Stripe hydratacja przez subscriber i handled per roster", () => {
  const data = { event_id: "evt_1", payment_intent_id: "pi_1", request_id: "req_1", id: "pay_1" }
  function setup(hydratedMarkets: string[], failureMarket?: string) {
    const failure = new Error("workflow failed in first market")
    const { db, seen, io } = hookedDb(() => {
      const market = marketContextStorage.getStore()?.market_id!
      return { rows: hydratedMarkets.includes(market) ? [{ payment_id: "pay_1", amount_minor: "420.00", order_metadata: { gp: { market_id: market } } }] : [] }
    })
    const executed: string[] = []
    const run = jest.fn(async (input: unknown) => {
      const market = marketContextStorage.getStore()?.market_id!
      executed.push(market)
      await io("RUN STRIPE WORKFLOW", [input])
      if (market === failureMarket) throw failure
      return { result: { event_id: "evt_1", deduplicated: false } }
    })
    jest.mocked(stripePaymentAuditWorkflow).mockReturnValue({ run } as never)
    return { container: scope(db), seen, executed, run, failure }
  }
  it("komplet identyfikatorów bez rynku nadal hydratuje pod hookiem; handled w drugim rynku", async () => {
    const built = setup(["market_b"])
    await stripePaymentAudit({ event: { name: "payment.captured", data }, container: built.container } as never)
    expect(built.executed).toEqual(["market_b"])
    expect(built.seen.filter((s) => s.sql.includes("FROM payment p")).map((s) => s.market)).toEqual(markets)
    expect(built.run).toHaveBeenCalledWith({ input: { eventType: "payment.captured", payload: expect.objectContaining({ market_id: "market_b" }) } })
  })
  it("brak pasującego rynku daje nazwany OUTSIDE_ROSTER i zero workflowów", async () => {
    const built = setup([])
    await expect(stripePaymentAudit({ event: { name: "payment.captured", data }, container: built.container } as never)).rejects.toThrow("GP_SYSTEM_ROW_OUTSIDE_ROSTER")
    expect(built.run).not.toHaveBeenCalled()
    expect(built.seen.map((s) => s.market)).toEqual(markets)
  })
  it("porażka pierwszego rynku nie pomija drugiego; rzuca pierwotny błąd mimo handled w drugim", async () => {
    const built = setup(markets, "market_a")
    await expect(stripePaymentAudit({ event: { name: "payment.captured", data }, container: built.container } as never)).rejects.toBe(built.failure)
    expect(built.executed).toEqual(markets)
    expect(getRingBuffer()).toEqual(expect.arrayContaining([expect.objectContaining({ code: "GP_SYSTEM_ROSTER_MARKET_FAILED", context: expect.objectContaining({ market_id: "market_a" }) })]))
  })
})
