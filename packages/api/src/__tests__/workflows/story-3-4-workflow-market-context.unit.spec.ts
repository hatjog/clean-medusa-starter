import { Modules } from "@medusajs/framework/utils"
import { handleStateOutboxSql, outboxEvents } from "../helpers/state-event-outbox-fake"
import { marketContextStorage } from "../../lib/market-context"

jest.mock("@medusajs/framework/workflows-sdk", () => ({
  createStep: (_name: string, invoke: Function, compensate?: Function) => ({ invoke, compensate }),
  createWorkflow: (_name: string, factory: Function) => factory,
  StepResponse: class { constructor(public output: unknown, public compensateInput: unknown) {} },
  WorkflowResponse: class {},
  transform: jest.fn(),
}))

import { StripePaymentAuditWorkflow, persistStripePaymentAuditStep } from "../../workflows/payment/stripe-payment-audit"
import { issueEntitlementStep } from "../../workflows/entitlements/issue-entitlement"
import { liveIssueEntitlementsWithinTx, liveIssueEntitlementsPerLineWithinTx } from "../../workflows/entitlements/live-issue-from-payment-intent"

const step = issueEntitlementStep as unknown as { invoke: Function; compensate: Function }
const payload = (market_id?: string) => ({
  market_id, event_id: "evt_scope", request_id: "req_scope", payment_intent_id: "pi_scope",
  payment_method_type: "card", processing_country: "PL", failure_code: "declined",
})

function database() {
  const scopes: unknown[] = []
  const outboxScopes: unknown[] = []
  const client = { query: jest.fn(async (sql?: string, values: readonly unknown[] = []): Promise<{ rows: never[]; rowCount: number }> => {
    if (sql?.includes("INSERT INTO domain_event_outbox")) outboxScopes.push(marketContextStorage.getStore())
    return (sql && handleStateOutboxSql(client, sql, values)) || { rows: [], rowCount: 1 }
  }), release: jest.fn() }
  const db = { connect: jest.fn(async () => { scopes.push(marketContextStorage.getStore()); return client }) }
  const eventBus = { emit: jest.fn(async () => undefined) }
  return { db, client, scopes, outboxScopes, eventBus, container: { resolve: (key: string) => key === Modules.EVENT_BUS ? eventBus : db } }
}

beforeEach(() => { process.env.GP_INSTANCE_ID = "gp-test" })

describe("Story 3.4 R-1/R-5 workflow context before acquire", () => {
  it.each(["bonbeauty", "testmarketb"])("payment failure, emit and compensation preserve %s outside HTTP", async (market) => {
    const f = database()
    const emittedScopes: unknown[] = []
    const workflow = new StripePaymentAuditWorkflow(f.db, { emit: async () => { emittedScopes.push(marketContextStorage.getStore()) } })
    const result = await workflow.processMutation("payment.failed", payload(market))
    expect(f.scopes[0]).toMatchObject({ market_id: market, instance_id: "gp-test" })
    expect(marketContextStorage.getStore()).toBeUndefined()
    await workflow.emit(result, payload(market))
    expect(emittedScopes).toEqual([])
    expect(f.outboxScopes).toEqual([expect.objectContaining({ market_id: market, instance_id: "gp-test" })])
    expect(outboxEvents(f.client)).toContainEqual(expect.objectContaining({
      event_type: "gp.payments.payment_failed.v1",
      scope: expect.objectContaining({ market_id: market, instance_id: "gp-test" }),
    }))
    const sqls = f.client.query.mock.calls.map(([sql]) => sql!)
    const append = sqls.findIndex((sql) => sql.includes("INSERT INTO domain_event_outbox"))
    expect(append).toBeGreaterThan(sqls.indexOf("BEGIN"))
    expect(append).toBeLessThan(sqls.indexOf("COMMIT"))
    await workflow.compensate(result)
    expect(f.scopes[1]).toMatchObject({ market_id: market, instance_id: "gp-test" })
    expect(f.client.query).toHaveBeenCalledWith(expect.stringContaining("DELETE FROM webhook_event_processed"), ["evt_scope"])
  })

  it("missing market refuses payment before connect", async () => {
    const f = database()
    await expect(new StripePaymentAuditWorkflow(f.db).processMutation("payment.failed", payload())).rejects.toMatchObject({ error_code: "GP_WORKFLOW_MARKET_CONTEXT_DENIED" })
    expect(f.db.connect).not.toHaveBeenCalled()
  })

  it("conflicting payload and ambient market refuses before connect", async () => {
    const f = database()
    await marketContextStorage.run({ market_id: "bonbeauty", instance_id: "gp-test" }, async () => {
      await expect(new StripePaymentAuditWorkflow(f.db).processMutation("payment.failed", payload("testmarketb"))).rejects.toMatchObject({ error_code: "GP_WORKFLOW_MARKET_CONTEXT_DENIED" })
    })
    expect(f.db.connect).not.toHaveBeenCalled()
  })

  it.each(["bonbeauty", "testmarketb"])("issue entitlement establishes %s before connect and restores compensation scope", async (market) => {
    const f = database()
    const stopped = new Error("stop at transaction body")
    f.client.query.mockRejectedValueOnce(stopped)
    await expect(step.invoke({ event_id: "evt", order_id: "ord", market_id: market }, { container: f.container })).rejects.toBe(stopped)
    expect(f.scopes[0]).toMatchObject({ market_id: market, instance_id: "gp-test" })
    await step.compensate({ entitlement_id: "ent_scope", idempotent: true, claim_token: "token", market_context: { market_id: market, instance_id: "gp-test" } }, { container: f.container })
    expect(f.scopes[1]).toMatchObject({ market_id: market, instance_id: "gp-test" })
  })

  it.each(["bonbeauty", "testmarketb"])("issue step persists %s scope in its actual compensation input", async (market) => {
    const f = database()
    f.client.query.mockImplementation(async (sql?: any) => ({ rows: sql?.includes("SELECT id, line_item_id, claim_token") ? [{ id: "ent_existing", line_item_id: null, claim_token: "existing_token" }] as any : [], rowCount: 1 }))
    const response = await step.invoke({ event_id: "evt", order_id: "ord", market_id: market }, { container: f.container })
    expect(response.compensateInput.market_context).toEqual({ market_id: market, instance_id: "gp-test" })
    await step.compensate(response.compensateInput, { container: f.container })
    expect(f.scopes).toHaveLength(2)
    expect(f.scopes.every((s: any) => s.market_id === market)).toBe(true)
  })

  it("issue entitlement without source refuses before resolving pool", async () => {
    const resolve = jest.fn()
    await expect(step.invoke({ event_id: "evt", order_id: "ord" }, { container: { resolve } })).rejects.toMatchObject({ error_code: "GP_WORKFLOW_MARKET_CONTEXT_DENIED" })
    expect(resolve).not.toHaveBeenCalled()
  })

  it.each(["bonbeauty", "testmarketb"])("fail-payment persist step carries %s through replay compensation", async (market) => {
    const f = database()
    const persist = persistStripePaymentAuditStep as unknown as { invoke: Function; compensate: Function }
    const response = await persist.invoke({ eventType: "payment.failed", payload: payload(market) }, { container: f.container })
    expect(response.compensateInput.market_context).toEqual({ market_id: market, instance_id: "gp-test" })
    await persist.compensate(response.compensateInput, { container: f.container })
    expect(f.scopes).toHaveLength(2)
    expect(f.scopes.every((s: any) => s.market_id === market)).toBe(true)
  })

  it.each(["bonbeauty", "testmarketb"])("Knex issue transaction is entered under %s and compensates under the persisted scope", async (market) => {
    const seen: unknown[] = []
    const db = {
      transaction: jest.fn(async (work: Function) => {
        seen.push(marketContextStorage.getStore())
        return work({ raw: async (sql: string) => ({ rows: sql.includes("SELECT id, line_item_id, claim_token") ? [{ id: "ent_existing", line_item_id: null, claim_token: "existing" }] : [], rowCount: 1 }) })
      }),
    }
    const container = { resolve: () => db }
    const response = await step.invoke({ event_id: "evt", order_id: "ord", market_id: market }, { container })
    await step.compensate(response.compensateInput, { container })
    expect(seen).toHaveLength(2)
    expect(seen.every((s: any) => s?.market_id === market && s?.instance_id === "gp-test")).toBe(true)
  })

  it("compensation scope cannot be replayed inside another market", async () => {
    const f = database()
    await marketContextStorage.run({ market_id: "testmarketb", instance_id: "gp-test" }, async () => {
      await expect(step.compensate({ entitlement_id: "ent", idempotent: true, claim_token: "token", market_context: { market_id: "bonbeauty", instance_id: "gp-test" } }, { container: f.container })).rejects.toMatchObject({ error_code: "GP_WORKFLOW_MARKET_CONTEXT_DENIED" })
    })
    expect(f.db.connect).not.toHaveBeenCalled()
  })

  it.each([liveIssueEntitlementsWithinTx, liveIssueEntitlementsPerLineWithinTx])("WithinTx entry requires caller context before any SQL (%#)", async (entry) => {
    const query = jest.fn()
    const input = { event_type: "gp.stripe.payment_intent_succeeded.v1", payload: { payment_intent_id: "pi", order_id: "ord" }, scope: { market_id: "bonbeauty", instance_id: "gp-test" } }
    await expect(entry({ query } as never, input as never, new Date())).rejects.toMatchObject({ error_code: "GP_SYSTEM_MARKET_CONTEXT_DENIED" })
    await marketContextStorage.run({ market_id: "testmarketb", instance_id: "gp-test" }, async () => {
      await expect(entry({ query } as never, input as never, new Date())).rejects.toMatchObject({ error_code: "GP_WORKFLOW_MARKET_CONTEXT_DENIED" })
    })
    expect(query).not.toHaveBeenCalled()
  })
})
