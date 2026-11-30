import { appendInstanceScopedRecordOnClient } from "../state-event-producer"
import { appendOutboxEvent, SELECT_PENDING_OUTBOX_SQL, validateOutboxEnvelope } from "../domain-event-outbox"

const common = {
  schema_version: "1", occurred_at: "2026-11-28T10:00:00.000Z", actor: "system",
  scope: { instance_id: "gp-test", market_id: "bonbeauty" }, idempotency_key: "r1-key",
}

describe("Story 4.3 R-0/R-4 — wszystkie istniejące koperty i kolejność outboxu", () => {
  it.each([
    ["gp.payments.payment_paid.v1", { payment_id: "pay_1" }, "payment:pay_1"],
    ["gp.entitlements.entitlement_lost_code_reissued.v1", { old_entitlement_id: "old", new_entitlement_id: "new" }, "new"],
    ["gp.entitlements.entitlement_retention_issued.v1", { original_entitlement_id: "old", retention_entitlement_id: "ret" }, "ret"],
  ])("%s zapisuje oryginalną kopertę w transakcji bez zmiany payloadu", async (event_type, payload, subject) => {
    const event = { ...common, event_type, payload }
    const calls: readonly unknown[][] = []
    const raw = jest.fn(async (_sql: string, bindings: readonly unknown[] = []) => {
      ;(calls as unknown[][]).push([...bindings]); return { rows: [{ outbox_id: "x" }] }
    })
    await appendOutboxEvent({ isTransaction: true, raw }, event)
    expect(calls[0][3]).toBe(subject)
    expect(JSON.parse(calls[0][6] as string)).toEqual(event)
  })

  it("remis occurred_at rozstrzyga kolejność INSERT, a nie hash idempotencji", () => {
    expect(SELECT_PENDING_OUTBOX_SQL).toMatch(/ORDER BY o\.occurred_at, o\.append_seq/)
    expect(SELECT_PENDING_OUTBOX_SQL).toMatch(/ORDER BY entitlement_id, occurred_at, append_seq/)
  })

  it("bogaty refund zachowuje domenowego aktora i sales_channel_id", () => {
    const event = { ...common, actor: "customer", scope: { ...common.scope, sales_channel_id: "sc_1" },
      event_type: "gp.entitlements.entitlement_refunded.v1", payload: { entitlement_id: "ent_1" } }
    expect(validateOutboxEnvelope(event)).toEqual(event)
  })
})


it("KU-278.6 instance carrier refuses successful state-change event types before SQL", async () => {
  const query = jest.fn()
  await expect(appendInstanceScopedRecordOnClient({ query }, {
    scope: { instance_id: "gp-test", market_id: null }, event_type: "gp.entitlements.entitlement_lost_code_reissued.v1",
    occurred_at: "2026-11-30T00:00:00Z", idempotency_key: "mutant", entitlement_id: "ent", payload: {},
  })).rejects.toMatchObject({ error_code: "GP_INSTANCE_RECORD_EVENT_TYPE_NOT_ALLOWED" })
  expect(query).not.toHaveBeenCalled()
})
