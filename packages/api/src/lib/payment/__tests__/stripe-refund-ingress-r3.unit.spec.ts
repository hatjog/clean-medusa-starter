import knex from "knex"
import { createHmac } from "node:crypto"
import { ContainerRegistrationKeys, Modules } from "@medusajs/framework/utils"
import { POST } from "../../../api/webhooks/stripe/payment-intent/route"
import { installRlsPoolHook, _resetRlsPoolHook, RlsMarketContextRequiredError } from "../../rls-pool-hook"

const secret = "whsec_refund_r2_fixture"
function event(overrides: Record<string, unknown> = {}) {
  return { id: "evt_r2", type: "charge.refunded", created: 1795900000,
    data: { object: { id: "ch_r2", payment_intent: "pi_r2", amount: 570,
      amount_refunded: 570, currency: "pln", refunds: { data: [{ id: "re_r2" }] }, ...overrides } } }
}

function harness(options: { noOrder?: boolean; outside?: boolean; failStore?: boolean; reversed?: boolean; transient?: boolean; invalidState?: boolean; priorMutation?: boolean; failRollback?: boolean; timeoutRollback?: boolean; failCommit?: boolean; orderIds?: string[] } = {}) {
  const db = knex({ client: "pg" })
  const rows = new Map<string, any>(), alerts = new Map<string, any>(), queries: string[] = []
  let acknowledgeRollback: (() => void) | undefined
  let markRollbackStarted!: () => void
  const rollbackStarted = new Promise<void>(resolve => { markRollbackStarted = resolve })
  const emit = jest.fn()
  const audit = new Set<string>()
  let snapshot = new Set<string>()
  const domain = new Map([["ent_prior", "ACTIVE"], ["ent_r3", "ACTIVE"]])
  let domainSnapshot = new Map(domain)
  const driver = { query: jest.fn((sql: any, ...args: any[]) => {
    const query = typeof sql === "string" ? { text: sql, values: args[0] } : sql
    const text = query.text as string, values = query.values ?? []
    queries.push(text)
    let result: any = { command: "SELECT", rows: [], rowCount: 0 }
    let error: Error | null = null
    if (/^BEGIN/i.test(text)) { snapshot = new Set(audit); domainSnapshot = new Map(domain) }
    else if (/^ROLLBACK/i.test(text)) {
      if (options.timeoutRollback) {
        markRollbackStarted()
        // Prawdziwy Knex czeka 5000 ms; sterownik nie potwierdza ROLLBACK.
        const cb = args.find(arg => typeof arg === "function")
        return new Promise(resolve => {
          acknowledgeRollback = () => {
            audit.clear(); for (const id of snapshot) audit.add(id)
            domain.clear(); for (const [id, state] of domainSnapshot) domain.set(id, state)
            if (cb) cb(null, { command: "ROLLBACK", rows: [], rowCount: 0 })
            resolve({ command: "ROLLBACK", rows: [], rowCount: 0 })
          }
        })
      }
      if (options.failRollback) error = new Error("rollback connection lost")
      else {
        audit.clear(); for (const id of snapshot) audit.add(id)
        domain.clear(); for (const [id, state] of domainSnapshot) domain.set(id, state)
      }
    }
    else if (/^COMMIT/i.test(text) && options.failCommit) error = new Error("commit connection lost")
    else if (text.includes("INSERT INTO webhook_event_processed")) {
      audit.add(values[0]); result = { command: "INSERT", rows: [{ event_id: values[0] }], rowCount: 1 }
    } else if (text.includes("SELECT id, state, entitlement_type FROM entitlement_instance")) {
      result.rows = [
        ...(options.priorMutation ? [{ id: "ent_prior", state: domain.get("ent_prior"), entitlement_type: "CREDIT_PACK" }] : []),
        { id: "ent_r3", state: options.invalidState ? "UNKNOWN_STATE" : "ACTIVE", entitlement_type: "CREDIT_PACK" },
      ]
    } else if (text.includes("FROM voucher_redemption redemption")) {
      if (options.transient) error = new Error("connection reset by peer")
      else if (options.reversed && values[0] !== "ent_prior") result.rows = [{ redemption_id: "red_r3", refund_reversed: true, corrected: false }]
    } else if (text.includes("UPDATE entitlement_instance")) {
      // Adapter $n → Knex ? układa wiązania według kolejności w SQL:
      // SET state = ?, updated_at = ? WHERE id = ?.
      domain.set(values[2], values[0])
    } else if (text.includes("INSERT INTO domain_event_outbox")) {
      result = { command: "INSERT", rows: [{ outbox_id: values[0] }], rowCount: 1 }
    } else if (text.includes("INSERT INTO mor_policy_dlq_entry")) {
      if (options.failStore) error = new Error("alarm write failed; whole statement rolled back")
      else {
        const split = text.indexOf("INSERT INTO alert_delivery")
        if ((rows.has(values[0]) && !/ON CONFLICT DO NOTHING/i.test(text.slice(0, split))) ||
            (alerts.has(values[7]) && !/ON CONFLICT DO NOTHING/i.test(text.slice(split)))) {
          error = new Error("duplicate DLQ/alert key")
        }
        if (!error && !rows.has(values[0])) rows.set(values[0], { instance_id: values[1], market_id: null, subject_id: values[3], reason: values[4], payload_ref: JSON.parse(values[5]) })
        if (!error && text.includes("INSERT INTO alert_delivery")) alerts.has(values[7]) || alerts.set(values[7], values[0])
        result = { command: "INSERT", rows: [], rowCount: 1 }
      }
    } else if (text.includes("FROM payment_session ps") && !options.noOrder) {
      result.rows = (options.orderIds ?? ["order_r2"]).map(order_id => ({ order_id }))
    } else if (text.includes("AS sales_channel_market_id")) {
      result.rows = [{ order_id: values[0], order_metadata: null, sales_channel_id: "sc_r2", sales_channel_market_id: options.outside ? "outside" : "bonbeauty" }]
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
  return { db, scope, rows, alerts, queries, emit, audit, domain, rollbackStarted, acknowledgeRollback: () => acknowledgeRollback?.() }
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

describe("Story 5.1 r3 — podpisany refund bez PI i trwałe odmowy workflow", () => {
  it.each([null, undefined, { id: null }])("brak PI %p ⇒ recovery po charge.id, ACK i dedupe", async payment_intent => {
    const h = harness(), input = event({ payment_intent })
    const response = await post(h, input)
    expect(response.statusCode).toBe(200)
    expect(response.body).toMatchObject({ reason: "refund_payment_intent_id_missing", recovery_recorded: true })
    expect([...h.rows.values()]).toEqual([expect.objectContaining({
      subject_id: "ch_r2",
      payload_ref: expect.objectContaining({ payment_intent_id: null, charge_id: "ch_r2", amount_minor: 570, currency: "PLN" }),
    })])
    expect(h.alerts.size).toBe(1)
    expect(h.queries.some(sql => /payment_session|webhook_event_processed|UPDATE entitlement_instance/.test(sql))).toBe(false)
    const original = [...h.rows.values()][0]
    expect((await post(h, event({ payment_intent, amount_refunded: 99 }))).statusCode).toBe(200)
    expect([...h.rows.values()][0]).toBe(original)
    expect([...h.rows.values()][0].payload_ref.amount_minor).toBe(570)
    expect(h.rows.size).toBe(1)
    expect(h.alerts.size).toBe(1)
    await expect(h.db.client.acquireConnection()).rejects.toBeInstanceOf(RlsMarketContextRequiredError)
  })

  it("brak PI i awaria zapisu ⇒ 500, bez fałszywego ACK", async () => {
    const h = harness({ failStore: true })
    expect((await post(h, event({ payment_intent: null }))).statusCode).toBe(500)
    expect(h.rows.size).toBe(0)
    expect(h.alerts.size).toBe(0)
  })

  it.each([
    ["refund_redemptions_reversed_nonterminal", { reversed: true }],
    ["refund_entitlement_transition_invalid", { invalidState: true }],
  ] as const)("%s ⇒ rollback audytu przed recovery i alarmem, potem 200", async (reason, options) => {
    const h = harness(options)
    const response = await post(h, event())
    expect(response.statusCode).toBe(200)
    expect(response.body).toMatchObject({ reason, recovery_recorded: true, refund_processed: false })
    expect(h.rows.size).toBe(1)
    expect(h.alerts.size).toBe(1)
    expect(h.audit.size).toBe(0)
    expect([...h.rows.values()][0].payload_ref.workflow_refusal).toEqual({
      entitlement_id: "ent_r3", order_id: "order_r2", state: "invalidState" in options ? "UNKNOWN_STATE" : "ACTIVE",
    })
    const rollback = h.queries.findIndex(sql => /^ROLLBACK/i.test(sql))
    expect(rollback).toBeGreaterThan(-1)
    expect(h.queries.findIndex(sql => sql.includes("INSERT INTO mor_policy_dlq_entry"))).toBeGreaterThan(rollback)
    expect(h.queries.some(sql => /UPDATE entitlement_instance|INSERT INTO voucher|INSERT INTO domain_event_outbox/.test(sql))).toBe(false)
    expect(h.emit).not.toHaveBeenCalled()
    expect((await post(h, event())).statusCode).toBe(200)
    expect(h.rows.size).toBe(1)
    expect(h.alerts.size).toBe(1)
    expect(h.audit.size).toBe(0)
  })

  it("trwała odmowa workflow i awaria recovery ⇒ 500 po rollbacku", async () => {
    const h = harness({ reversed: true, failStore: true })
    expect((await post(h, event())).statusCode).toBe(500)
    expect(h.queries.some(sql => /^ROLLBACK/i.test(sql))).toBe(true)
    expect(h.audit.size).toBe(0)
    expect(h.rows.size).toBe(0)
    expect(h.alerts.size).toBe(0)
  })

  it("awaria przejściowa workflow ⇒ 500 po rollbacku, bez DLQ i alarmu trwałej odmowy", async () => {
    const h = harness({ transient: true })
    expect((await post(h, event())).statusCode).toBe(500)
    expect(h.queries.some(sql => /^ROLLBACK/i.test(sql))).toBe(true)
    expect(h.audit.size).toBe(0)
    expect(h.rows.size).toBe(0)
    expect(h.alerts.size).toBe(0)
  })

  it("odmowa pierwszego zamówienia nie gubi pozostałych jednostek przed ACK", async () => {
    const h = harness({ reversed: true, orderIds: ["order_a", "order_b"] })
    expect((await post(h, event())).statusCode).toBe(200)
    expect([...h.rows.values()].map(row => row.payload_ref.workflow_refusal.order_id).sort()).toEqual(["order_a", "order_b"])
    expect(h.alerts.size).toBe(2)
    expect(h.audit.size).toBe(0)
    expect((await post(h, event())).statusCode).toBe(200)
    expect(h.rows.size).toBe(2)
    expect(h.alerts.size).toBe(2)
  })

  it("odmowa drugiego uprawnienia cofa wcześniejszy UPDATE i audyt przed recovery", async () => {
    const h = harness({ reversed: true, priorMutation: true })
    expect((await post(h, event())).statusCode).toBe(200)
    expect(h.queries.some(sql => sql.includes("UPDATE entitlement_instance"))).toBe(true)
    expect([...h.domain.values()]).toEqual(["ACTIVE", "ACTIVE"])
    expect(h.audit.size).toBe(0)
    expect(h.rows.size).toBe(1)
    expect(h.alerts.size).toBe(1)
    const rollback = h.queries.findIndex(sql => /^ROLLBACK/i.test(sql))
    expect(h.queries.findIndex(sql => sql.includes("INSERT INTO mor_policy_dlq_entry"))).toBeGreaterThan(rollback)
  })

  it.each([{ reversed: true }, { invalidState: true }])("nieudany rollback po trwałej odmowie %p ⇒ 500 i zero recovery/alarmu", async options => {
    const h = harness({ ...options, priorMutation: true, failRollback: true })
    expect((await post(h, event())).statusCode).toBe(500)
    expect(h.queries.some(sql => /^ROLLBACK/i.test(sql))).toBe(true)
    expect(h.domain.get("ent_prior")).toBe("REFUNDED")
    expect(h.audit.size).toBe(1)
    expect(h.rows.size).toBe(0)
    expect(h.alerts.size).toBe(0)
  })

  it.each([false, true])("r4 N5: poprawny handler, failCommit=%p ⇒ wynik COMMIT wyznacza HTTP, bez recovery", async failCommit => {
    const h = harness({ failCommit })
    const response = await post(h, event())
    expect(h.queries.some(sql => /^COMMIT/i.test(sql))).toBe(true)
    expect(response.statusCode).toBe(failCommit ? 500 : 200)
    expect(h.rows.size).toBe(0)
    expect(h.alerts.size).toBe(0)
    if (!failCommit) {
      expect(response.body).toMatchObject({ refund_processed: true })
      expect(h.domain.get("ent_r3")).toBe("REFUNDED")
      expect(h.audit.size).toBe(1)
    }
  })

  it.each([
    ["refund_redemptions_reversed_nonterminal", { reversed: true }],
    ["refund_entitlement_transition_invalid", { invalidState: true }],
  ] as const)("r4 N5: %s czeka na ACK rollbacku przed recovery i 200", async (reason, options) => {
    const h = harness({ ...options, priorMutation: true, timeoutRollback: true })
    let responded = false
    const pending = post(h, event()).then(response => { responded = true; return response })
    await h.rollbackStarted
    expect(h.domain.get("ent_prior")).toBe("REFUNDED")
    expect(h.audit.size).toBe(1)
    expect(h.rows.size).toBe(0)
    expect(h.alerts.size).toBe(0)
    expect(responded).toBe(false)
    h.acknowledgeRollback()
    const response = await pending
    expect(response.statusCode).toBe(200)
    expect(response.body).toMatchObject({ reason, recovery_recorded: true })
    expect([...h.domain.values()]).toEqual(["ACTIVE", "ACTIVE"])
    expect(h.audit.size).toBe(0)
    expect(h.rows.size).toBe(1)
    expect(h.alerts.size).toBe(1)
  })

  it.each([
    ["refund_redemptions_reversed_nonterminal", { reversed: true }],
    ["refund_entitlement_transition_invalid", { invalidState: true }],
  ] as const)("r4 N5: %s i timeout ROLLBACK ⇒ 500 bez recovery/alarmu, także po spóźnionym ACK", async (_reason, options) => {
    const h = harness({ ...options, priorMutation: true, timeoutRollback: true })
    const response = await post(h, event())
    expect(h.queries.some(sql => /^ROLLBACK/i.test(sql))).toBe(true)
    // Wcześniejsza mutacja i audyt nadal istnieją przed potwierdzeniem.
    expect(h.domain.get("ent_prior")).toBe("REFUNDED")
    expect(h.audit.size).toBe(1)
    const beforeLateAck = { status: response.statusCode, rows: h.rows.size, alerts: h.alerts.size,
      recoverySql: h.queries.some(sql => sql.includes("INSERT INTO mor_policy_dlq_entry")) }
    h.acknowledgeRollback()
    await new Promise(resolve => setImmediate(resolve))
    expect(h.domain.get("ent_prior")).toBe("ACTIVE")
    expect(h.audit.size).toBe(0)
    expect(beforeLateAck).toEqual({ status: 500, rows: 0, alerts: 0, recoverySql: false })
    expect(response.body).toMatchObject({ reason: "refund_processing_failed" })
    expect(h.rows.size).toBe(0)
    expect(h.alerts.size).toBe(0)
    expect(h.emit).not.toHaveBeenCalled()
  }, 12000)

})
