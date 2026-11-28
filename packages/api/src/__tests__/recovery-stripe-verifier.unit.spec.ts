/**
 * v1.17.0 Story 8.1 AC3 (DW-15-348, Z-1) — adapter weryfikatora recovery odpytuje
 * Stripe TEST; brak klucza / klucz nie-testowy / 401 = NEEDS-LIVE-RUN, nigdy PASS.
 */
import { describe, expect, it } from "@jest/globals"

import {
  RECOVERY_STRIPE_TEST_KEY_ENV_VAR,
  verifyStripeReference,
  type StripeVerifierFetch,
} from "../lib/recovery/recovery-stripe-verifier"

const KEY = "sk_test_fake_for_unit"
function fetchReturning(status: number, body: unknown, seen: string[] = []): StripeVerifierFetch {
  return async (url, init) => {
    seen.push(`${init.method} ${url} ${init.headers.authorization === `Bearer ${KEY}` ? "auth" : "noauth"}`)
    return { status, json: async () => body }
  }
}
const env = { [RECOVERY_STRIPE_TEST_KEY_ENV_VAR]: KEY }

describe("Story 8.1 AC3 — weryfikator Stripe TEST", () => {
  it("brak klucza w env → NEEDS-LIVE-RUN (z1_key_missing), bez odpytania", async () => {
    const seen: string[] = []
    const r = await verifyStripeReference("re_123", { env: {}, fetch: fetchReturning(200, {}, seen) })
    expect(r).toEqual({ verdict: "NEEDS-LIVE-RUN", reference: "re_123", probe: "z1_key_missing" })
    expect(seen).toHaveLength(0)
  })

  it("klucz live → NEEDS-LIVE-RUN (z1_key_not_test), nigdy żywy PSP", async () => {
    const seen: string[] = []
    const r = await verifyStripeReference("pi_1", { env: { [RECOVERY_STRIPE_TEST_KEY_ENV_VAR]: "sk_live_x" }, fetch: fetchReturning(200, {}, seen) })
    expect(r.verdict).toBe("NEEDS-LIVE-RUN")
    expect(seen).toHaveLength(0)
  })

  it("401 z API Stripe → NEEDS-LIVE-RUN (z1_unauthorized), nie PASS", async () => {
    const r = await verifyStripeReference("re_123", { env, fetch: fetchReturning(401, { error: {} }) })
    expect(r).toMatchObject({ verdict: "NEEDS-LIVE-RUN", probe: "z1_unauthorized", http_status: 401 })
  })

  it("odpowiedź Stripe trafia do wyniku weryfikatora (refund)", async () => {
    const seen: string[] = []
    const r = await verifyStripeReference("re_123", {
      env,
      fetch: fetchReturning(200, { id: "re_123", object: "refund", status: "succeeded", amount: 1500, currency: "pln", livemode: false }, seen),
    })
    expect(seen).toEqual(["GET https://api.stripe.com/v1/refunds/re_123 auth"])
    expect(r).toEqual({
      verdict: "PASS",
      reference: "re_123",
      kind: "refund",
      stripe: { id: "re_123", object: "refund", status: "succeeded", amount: 1500, currency: "pln", livemode: false },
    })
    expect(JSON.stringify(r)).not.toContain(KEY)
  })

  it("PaymentIntent: zapytanie o payment_intents; status nieterminalny = FAIL z odpowiedzią", async () => {
    const seen: string[] = []
    const r = await verifyStripeReference("pi_9", {
      env,
      fetch: fetchReturning(200, { id: "pi_9", object: "payment_intent", status: "requires_payment_method", amount: 10, currency: "pln", livemode: false }, seen),
    })
    expect(seen[0]).toContain("/payment_intents/pi_9")
    expect(r).toMatchObject({ verdict: "FAIL", reason: "stripe_status_requires_payment_method", stripe: { id: "pi_9" } })
  })

  it("404, obiekt livemode, brak odpowiedzi i nieznana referencja → FAIL z nazwą", async () => {
    expect(await verifyStripeReference("re_1", { env, fetch: fetchReturning(404, {}) })).toMatchObject({ verdict: "FAIL", reason: "stripe_reference_not_found" })
    expect(
      await verifyStripeReference("re_1", { env, fetch: fetchReturning(200, { id: "re_1", status: "succeeded", livemode: true }) })
    ).toMatchObject({ verdict: "FAIL", reason: "stripe_livemode_object" })
    expect(
      await verifyStripeReference("re_1", { env, fetch: async () => { throw new Error("ECONNREFUSED") } })
    ).toMatchObject({ verdict: "FAIL", reason: "stripe_no_response" })
    expect(await verifyStripeReference("ch_1", { env, fetch: fetchReturning(200, {}) })).toMatchObject({ verdict: "FAIL", reason: "unrecognized_reference" })
  })

  it("fix r2 refund_confirmed + pi_: PASS tylko przy realnym zwrocie PI; bez zwrotu FAIL; 5xx = transient", async () => {
    const pi = { id: "pi_7", object: "payment_intent", status: "succeeded", amount: 500, currency: "pln", livemode: false }
    const fetchWith = (refunds: unknown, status = 200, seen: string[] = []): StripeVerifierFetch => async (url) => {
      seen.push(url)
      if (url.includes("/refunds?payment_intent=")) return { status, json: async () => ({ object: "list", data: refunds }) }
      return { status: 200, json: async () => pi }
    }
    const seen: string[] = []
    const ok = await verifyStripeReference("pi_7", {
      env,
      purpose: "refund_confirmed",
      fetch: fetchWith([{ id: "re_7", status: "succeeded", amount: 500, payment_intent: "pi_7", livemode: false }], 200, seen),
    })
    expect(seen).toEqual(["https://api.stripe.com/v1/payment_intents/pi_7", "https://api.stripe.com/v1/refunds?payment_intent=pi_7&limit=100"])
    expect(ok).toMatchObject({ verdict: "PASS", refunds: [{ id: "re_7", status: "succeeded", amount: 500 }] })
    expect(await verifyStripeReference("pi_7", { env, purpose: "refund_confirmed", fetch: fetchWith([]) })).toMatchObject({
      verdict: "FAIL",
      reason: "stripe_no_refund_for_payment_intent",
    })
    // zwrot nieudany nie jest dowodem zwrotu
    expect(
      await verifyStripeReference("pi_7", { env, purpose: "refund_confirmed", fetch: fetchWith([{ id: "re_x", status: "failed", amount: 500, payment_intent: "pi_7" }]) })
    ).toMatchObject({ verdict: "FAIL", reason: "stripe_no_refund_for_payment_intent" })
    expect(await verifyStripeReference("pi_7", { env, purpose: "refund_confirmed", fetch: fetchWith([], 503) })).toMatchObject({
      verdict: "FAIL",
      transient: true,
    })
    // fix r3 (codex F1): zwrot `pending` nie potwierdza refund_confirmed (może jeszcze przejść w failed)
    expect(
      await verifyStripeReference("pi_7", { env, purpose: "refund_confirmed", fetch: fetchWith([{ id: "re_p", status: "pending", amount: 500, payment_intent: "pi_7" }]) })
    ).toMatchObject({ verdict: "FAIL", reason: "stripe_no_refund_for_payment_intent" })
    const reFetch = (status: string): StripeVerifierFetch => async () => ({
      status: 200,
      json: async () => ({ id: "re_9", object: "refund", status, amount: 500, currency: "pln", livemode: false }),
    })
    expect(await verifyStripeReference("re_9", { env, purpose: "refund_confirmed", fetch: reFetch("pending") })).toMatchObject({
      verdict: "FAIL",
      reason: "stripe_refund_not_confirmed_pending",
    })
    expect((await verifyStripeReference("re_9", { env, purpose: "refund_confirmed", fetch: reFetch("succeeded") })).verdict).toBe("PASS")
    // funds_recovered nie wymaga zwrotu
    expect((await verifyStripeReference("pi_7", { env, purpose: "funds_recovered", fetch: fetchWith([]) })).verdict).toBe("PASS")
  })
})
