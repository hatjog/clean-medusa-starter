import { getRingBuffer, _resetRingBuffer } from "../../../lib/alert-emit"
import { runInSystemMarketContext } from "../../../lib/system-market-context"
import { StripePaymentAuditWorkflow } from "../../../workflows/payment/stripe-payment-audit"
import { outboxEvents } from "../../helpers/state-event-outbox-fake"
import { handleOwedUnitBarrierSql } from "./owed-unit-barrier-fake"

/** A transactional SQL model; the workflow and outbox adapter remain real. */
class PaymentTransactionModel {
  queries: string[] = []
  dedup = new Set<string>()
  entitlements = new Set<string>()
  vouchers = new Set<string>()
  instanceRecords: Array<Record<string, unknown>> = []
  instanceRecordIds = new Set<string>()
  instanceId: string | null = null
  beforeCommit?: () => void
  outboxAtCommit: ReturnType<typeof outboxEvents> = []
  inTransaction = false
  failOnEventType: string | null = null
  release = jest.fn()
  private snapshot?: {
    dedup: Set<string>; entitlements: Set<string>; vouchers: Set<string>
    instanceRecords: Array<Record<string, unknown>>; instanceRecordIds: Set<string>
  }

  async query<T = Record<string, unknown>>(sql: string, params: readonly unknown[] = []): Promise<{ rows: T[]; rowCount: number }> {
    const text = sql.trim()
    this.queries.push(text)
    const result = (rows: unknown[] = [], rowCount = rows.length) => ({ rows: rows as T[], rowCount })
    if (text === "BEGIN") {
      this.inTransaction = true
      this.snapshot = {
        dedup: new Set(this.dedup), entitlements: new Set(this.entitlements),
        vouchers: new Set(this.vouchers), instanceRecords: [...this.instanceRecords], instanceRecordIds: new Set(this.instanceRecordIds),
      }
    }
    if (text.includes("INSERT INTO domain_event_outbox")) {
      expect(this.inTransaction).toBe(true)
      const event = JSON.parse(String(params[6]))
      if (event.event_type === this.failOnEventType) throw new Error("TEST_OUTBOX_WRITE_FAILED")
    }
    const outboxOrBarrier = handleOwedUnitBarrierSql(this, sql, params)
    if (outboxOrBarrier) return outboxOrBarrier as { rows: T[]; rowCount: number }
    if (text === "COMMIT") {
      this.beforeCommit?.()
      this.outboxAtCommit = [...outboxEvents(this)]
      this.inTransaction = false
      return result()
    }
    if (text === "ROLLBACK") {
      const before = this.snapshot!
      this.dedup = before.dedup
      this.entitlements = before.entitlements
      this.vouchers = before.vouchers
      this.instanceRecords = before.instanceRecords
      this.instanceRecordIds = before.instanceRecordIds
      this.inTransaction = false
      return result()
    }
    if (text === "BEGIN" || /^(?:SAVEPOINT|RELEASE SAVEPOINT|ROLLBACK TO SAVEPOINT) /.test(text)) return result()
    if (text.includes("INSERT INTO webhook_event_processed")) {
      const key = String(params[0])
      if (this.dedup.has(key)) return result()
      this.dedup.add(key)
      return result([], 1)
    }
    if (text.includes("UPDATE webhook_event_processed")) return result([], 1)
    if (text.includes("FROM order_item")) return result([{
      line_item_id: "line-r1", line_title: "Test service", seller_id: "seller-r1",
      seller_name: "Test salon", seller_handle: "test-salon",
    }])
    if (text.startsWith("SELECT") && text.includes("FROM entitlement_instance")) return result()
    if (text.includes("INSERT INTO entitlement_instance")) {
      this.entitlements.add(String(params[0]))
      return result([], 1)
    }
    if (text.includes("INSERT INTO voucher")) {
      this.vouchers.add(String(params[0]))
      return result([], 1)
    }
    if (text.startsWith("SELECT set_config('app.gp_instance_id'")) {
      this.instanceId = String(params[0])
      return result([{ set_config: this.instanceId }])
    }
    if (text.includes("INSERT INTO instance_state_event_record")) {
      expect(this.inTransaction).toBe(true)
      const record = JSON.parse(String(params[4]))
      if (record.event_type.endsWith("_refused_without_market")) expect(this.instanceId).toBe(params[1])
      const id = String(params[0])
      if (this.instanceRecordIds.has(id)) return result([], 0)
      this.instanceRecordIds.add(id)
      this.instanceRecords.push(record)
      return result([], 1)
    }
    throw new Error(`Unexpected SQL in payment outbox model: ${text}`)
  }
}

const now = new Date("2026-11-29T10:00:00.000Z")
const originalInstance = process.env.GP_INSTANCE_ID
beforeEach(() => { process.env.GP_INSTANCE_ID = "gp-test" })
afterEach(() => {
  if (originalInstance === undefined) delete process.env.GP_INSTANCE_ID
  else process.env.GP_INSTANCE_ID = originalInstance
})

function payload(withOrder = false) {
  return {
    event_id: "evt-r1", request_id: "req-r1", payment_intent_id: "pi-r1",
    payment_id: "pay-r1", market_id: "bonbeauty", payment_method_type: "card",
    processing_country: "PL", amount_minor: 19900, currency: "PLN",
    failure_code: "card_declined", refund_id: "refund-r1", refund_amount: 19900,
    ...(withOrder ? {
      order_id: "order-r1",
      entitlement_profile: {
        profile_id: "voucher-r1", entitlement_type: "VOUCHER_AMOUNT" as const,
        policy: { validity_days: 365 }, currency: "PLN", amount_minor: 19900,
      },
    } : {}),
  }
}

function fixture() {
  const client = new PaymentTransactionModel()
  const connect = jest.fn(async () => client)
  const eventBus = { emit: jest.fn(async () => undefined) }
  const logger = { info: jest.fn(), warn: jest.fn(), error: jest.fn() }
  const workflow = new StripePaymentAuditWorkflow({ connect }, eventBus, logger)
  return { client, connect, eventBus, logger, workflow }
}

describe("Story 4.3 R-0: payment and existing genesis producers persist before COMMIT", () => {
  it.each([
    ["payment.failed", "gp.payments.payment_failed.v1"],
    ["payment.captured", "gp.payments.payment_paid.v1"],
    ["payment.refunded", "gp.payments.payment_refunded.v1"],
  ] as const)("%s without order persists its payment-only envelope, with no post-commit emission", async (eventType, eventName) => {
    const { client, eventBus, workflow } = fixture()
    await workflow.process(eventType, payload(), now)
    expect(client.outboxAtCommit).toHaveLength(1)
    expect(client.outboxAtCommit[0]).toMatchObject({
      event_type: eventName, scope: { instance_id: "gp-test", market_id: "bonbeauty" },
    })
    expect(outboxEvents(client)).toEqual(client.outboxAtCommit)
    const insert = client.queries.findIndex((sql) => sql.includes("INSERT INTO domain_event_outbox"))
    expect(insert).toBeGreaterThan(client.queries.indexOf("BEGIN"))
    expect(insert).toBeLessThan(client.queries.indexOf("COMMIT"))
    expect(client.entitlements.size).toBe(0)
    expect(eventBus.emit).not.toHaveBeenCalled()
    expect(client.release).toHaveBeenCalledTimes(1)
  })

  it("captured with order persists genesis, paid and issued envelopes with the business effect in one transaction", async () => {
    const { client, eventBus, workflow } = fixture()
    const result = await workflow.process("payment.captured", payload(true), now)
    expect(result.entitlement?.idempotent).toBe(false)
    expect(client.entitlements.size).toBe(1)
    expect(client.vouchers.size).toBe(1)
    expect(client.outboxAtCommit.map((event) => event.event_type)).toEqual([
      "gp.entitlements.entitlement_state_changed.v1",
      "gp.payments.payment_paid.v1",
      "gp.entitlements.entitlement_issued.v1",
    ])
    for (const event of client.outboxAtCommit) {
      expect(event).toMatchObject({ scope: { instance_id: "gp-test", market_id: "bonbeauty" } })
    }
    expect(eventBus.emit).not.toHaveBeenCalled()
    const outboxBeforeReplay = [...outboxEvents(client)]
    const replay = await workflow.process("payment.captured", payload(true), now)
    expect(replay.deduplicated).toBe(true)
    expect(outboxEvents(client)).toEqual(outboxBeforeReplay)
    expect(eventBus.emit).not.toHaveBeenCalled()
  })

  it("failure appending the issued envelope rolls back prior outbox rows, dedup and entitlement issuance", async () => {
    const { client, eventBus, workflow } = fixture()
    client.failOnEventType = "gp.entitlements.entitlement_issued.v1"
    await expect(workflow.process("payment.captured", payload(true), now)).rejects.toThrow("TEST_OUTBOX_WRITE_FAILED")
    expect(client.queries).toContain("ROLLBACK")
    expect(client.queries).not.toContain("COMMIT")
    expect(outboxEvents(client)).toEqual([])
    expect(client.dedup.size).toBe(0)
    expect(client.entitlements.size).toBe(0)
    expect(client.vouchers.size).toBe(0)
    expect(eventBus.emit).not.toHaveBeenCalled()
  })

  it("missing market persists a named instance record before commit without creating a market envelope", async () => {
    const { client, eventBus, logger, workflow } = fixture()
    await runInSystemMarketContext({
      markets: ["bonbeauty"], instanceId: "gp-test",
      origin: { surface: "workflow", name: "payment-instance-record-test" },
    }, () => workflow.process("payment.failed", { ...payload(), market_id: undefined }, now))
    expect(outboxEvents(client)).toEqual([])
    expect(client.instanceRecords).toEqual([expect.objectContaining({
      scope: { instance_id: "gp-test", market_id: null }, event_type: "payment_audit.failed",
    })])
    expect(logger.warn).toHaveBeenCalledWith(expect.stringContaining("GP_STATE_EVENT_INSTANCE_SCOPED"))
    const insert = client.queries.findIndex((sql) => sql.includes("INSERT INTO instance_state_event_record"))
    expect(insert).toBeLessThan(client.queries.indexOf("COMMIT"))
    expect(eventBus.emit).not.toHaveBeenCalled()
  })

  it("missing runtime identity refuses the real workflow entry before any database acquire", async () => {
    const { client, connect, eventBus, workflow } = fixture()
    delete process.env.GP_INSTANCE_ID
    await expect(workflow.process("payment.captured", payload(), now)).rejects.toMatchObject({
      error_code: "GP_RUNTIME_INSTANCE_UNCONFIGURED",
    })
    expect(connect).not.toHaveBeenCalled()
    expect(client.queries).toEqual([])
    expect(eventBus.emit).not.toHaveBeenCalled()
  })
})


it("KU-278.6 captured genesis without market commits one refusal, zero state/outbox and returns ACK-safe result", async () => {
  const { client, eventBus, workflow } = fixture()
  const result = await workflow.process("payment.captured", { ...payload(true), market_id: null }, now)
  expect(result.envelope.entitlement_issue_failed_reason).toBe("GP_STATE_CHANGE_MARKET_REQUIRED")
  expect(client.entitlements.size).toBe(0)
  expect(client.vouchers.size).toBe(0)
  expect(outboxEvents(client)).toEqual([])
  expect(client.instanceRecords).toEqual([expect.objectContaining({
    event_type: "entitlement_genesis_active_refused_without_market",
    payload: expect.objectContaining({ order_id: "order-r1", amount_minor: 19900,
      error_code: "GP_STATE_CHANGE_MARKET_REQUIRED", recovery_state: "pending_market_resolution" }),
  })])
  expect(client.queries).toContain("COMMIT")
  expect(eventBus.emit).not.toHaveBeenCalled()
})


it("review: persisted Stripe refusal emits exactly one structured alarm after COMMIT and deduplicates replay", async () => {
  _resetRingBuffer()
  const { client, workflow } = fixture()
  client.beforeCommit = () => expect(getRingBuffer().filter(a => a.code === "GP_STATE_CHANGE_MARKET_REQUIRED")).toEqual([])
  const input = { ...payload(true), market_id: null }
  const first = await workflow.process("payment.captured", input, now)
  expect(first.deduplicated).toBe(false)
  const alarms = getRingBuffer().filter(a => a.code === "GP_STATE_CHANGE_MARKET_REQUIRED")
  expect(alarms).toHaveLength(1)
  expect(alarms[0]).toMatchObject({ context: { instance_id: "gp-test", order_id: "order-r1", amount_minor: 19900 } })
  expect(client.queries).toContain("COMMIT")
  client.beforeCommit = undefined
  const replay = await workflow.process("payment.captured", input, now)
  expect(replay.deduplicated).toBe(true)
  expect(client.instanceRecords).toHaveLength(1)
  expect(getRingBuffer().filter(a => a.code === "GP_STATE_CHANGE_MARKET_REQUIRED")).toEqual(alarms)
  expect(client.entitlements.size).toBe(0)
  expect(client.vouchers.size).toBe(0)
  expect(outboxEvents(client)).toEqual([])
})
