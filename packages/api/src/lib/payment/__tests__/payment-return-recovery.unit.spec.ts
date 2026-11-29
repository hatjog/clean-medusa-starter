import { describe, it, expect, jest } from "@jest/globals"
import { handlePaymentChargeRead } from "../../../api/store/carts/[id]/payment-charge/route"
import { readFileSync } from "node:fs"
import path from "node:path"
import returnCopy from "../payment-return-copy.json"
import { marketContextStorage } from "../../market-context"

// Kształt wejścia storefrontu: odczyt payment-charge po completion_failed.
export function fixture(status = "requires_capture", released = false) {
  const traces = new Map<string, any>()
  const notification = { createNotifications: jest.fn(async () => ({ status: "success", external_id: "msg_61" })) }
  const readQuery = jest.fn(async (_scope: unknown, sql: string, args: readonly any[] = []) => {
    if (/order_cart/i.test(sql)) return []
    if (/SELECT DISTINCT.*payment_intent_id/s.test(sql) || /FROM payment_session/s.test(sql)) return [{ payment_intent_id: "pi_61" }]
    if (/FROM cart\b/.test(sql)) return [{ email: "buyer@example.test", locale: "pl" }]
    if (/FROM market_runtime_config/.test(sql)) return [{ money_path_brakes: { fr_9_delivery_idempotency: released ? "released" : "engaged" } }]
    if (/INSERT INTO deferred_issuance_trace/.test(sql)) {
      if (traces.size) return []
      const row = { trace_id: args[0], payment_intent_id: args[8], stripe_event_id: args[9], provenance_source: args[7], buyer_mail: null }
      traces.set(row.trace_id, row); return [{ trace_id: row.trace_id }]
    }
    if (/UPDATE deferred_issuance_trace/.test(sql)) {
      const row = [...traces.values()][0]
      if (!row) return []
      if (sql.includes('buyer_mail IS NULL') && row.buyer_mail?.dispatch !== 'deferred' && row.buyer_mail) return []
      row.buyer_mail = JSON.parse(args[0]); return [{ ...row }]
    }
    if (/FROM deferred_issuance_trace/.test(sql)) return [...traces.values()]
    throw new Error(`Nieobsługiwany SQL: ${sql}`)
  })
  const scope = { resolve: (key: string) => {
    if (key === "__pg_connection__") return { client: { acquireConnection: async () => ({ query: async (sql: string, args: unknown[]) => /pg_try_advisory_lock/.test(sql) ? { rows: [{ locked: true }] } : /pg_advisory_unlock/.test(sql) ? { rows: [{ unlocked: true }] } : { rows: await readQuery(scope, sql, args) } }), releaseConnection: async () => {} } }
    if (key === "notification") return notification
    if (key === "logger") return { warn: jest.fn() }
    throw new Error(`Missing ${key}`)
  } }
  const req = { params: { id: "cart_61" }, scope }
  const res: any = { status: () => res, json: (body: any) => { res.body = body; return res } }
  const run = () => marketContextStorage.run({ market_id: "bonbeauty", instance_id: "gp-test" }, () => handlePaymentChargeRead(req as never, res, { readQuery: readQuery as never, retrievePaymentIntentStatus: async () => status }))
  return { run, traces, res, readQuery, notification }
}

describe("Story 6.1 r2 — storefront payment-charge recovery", () => {
  it("requires_capture bez webhooka tworzy jeden rekord per PI i trwałe deferred", async () => {
    const f = fixture(); await f.run(); await f.run()
    expect(f.traces.size).toBe(1)
    expect([...f.traces.values()][0]).toMatchObject({ trace_id: "pi_61#psp-observation", stripe_event_id: null, provenance_source: "return-resolver-psp-observation", buyer_mail: { dispatch: "deferred", content_key: "return_row_charged_without_order" } })
    expect(f.res.body.buyer_mail).toMatchObject({ dispatch: "deferred", reason: "money_path_brake_engaged" })
    expect(f.notification.createNotifications).not.toHaveBeenCalled()
  })
  it("zwolniony hamulec używa toru notyfikacji, treści strony i stabilnego klucza; ponowienie nie wysyła drugi raz", async () => {
    const f = fixture("succeeded", true); await f.run(); await f.run()
    expect(f.notification.createNotifications).toHaveBeenCalledTimes(1)
    expect(f.notification.createNotifications).toHaveBeenCalledWith(expect.objectContaining({
      template: "return_row_charged_without_order", idempotency_key: "payment-return:gp-test:bonbeauty:pi_61",
      data: expect.objectContaining({ ...returnCopy.pl, content_key: "return_row_charged_without_order", consent_basis: "transactional_critical" }),
    }))
    expect(f.res.body.buyer_mail.dispatch).toBe("sent")
  })
  it("błąd dostawcy zapisuje deferred zamiast zapewnienia o wysłaniu", async () => {
    const f = fixture("succeeded", true)
    f.notification.createNotifications.mockRejectedValueOnce(new Error("provider failed"))
    await f.run()
    expect(f.res.body.buyer_mail.dispatch).toBe("deferred")
    expect([...f.traces.values()][0].buyer_mail.dispatch).toBe("deferred")
  })
  it("pending dostawcy pozostaje queued", async () => {
    const f = fixture("succeeded", true)
    f.notification.createNotifications.mockResolvedValueOnce({ status: "pending", external_id: "" })
    await f.run(); expect(f.res.body.buyer_mail.dispatch).toBe("queued")
  })
  it("success bez external_id nie oznacza wysłania", async () => {
    const f = fixture("succeeded", true)
    f.notification.createNotifications.mockResolvedValueOnce({ status: "success", external_id: "" })
    await f.run(); expect(f.res.body.buyer_mail.dispatch).toBe("deferred")
  })
  it("kopia maila jest identyczna z tym samym content_key strony w czterech locale", () => {
    for (const locale of ["pl", "en", "ua", "de"] as const) {
      const messages = JSON.parse(readFileSync(path.resolve(process.cwd(), `../storefront/messages/${locale}.json`), "utf8"))
      expect(returnCopy[locale]).toEqual(messages.payment_status.return_row_charged_without_order)
    }
  })
  it("brak obciążenia nie produkuje recovery ani maila", async () => {
    const f = fixture("requires_payment_method"); await f.run()
    expect(f.traces.size).toBe(0); expect(f.res.body.buyer_mail).toBeNull()
  })
  it("succeeded po completion_failed jest producentem bez webhooka", async () => {
    const f = fixture("succeeded"); await f.run()
    expect(f.traces.size).toBe(1)
  })
})
