/**
 * recovery-stripe-verifier.ts — v1.17.0 Story 8.1 AC3 (FR-28 T1, AD-72, DW-15-348, Z-1).
 *
 * Adapter weryfikatora recovery: referencja zwrotu (`re_…`) albo PaymentIntentu
 * (`pi_…`) jest weryfikowana ODPYTANIEM Stripe TEST, a wynik odpytania trafia
 * do odpowiedzi weryfikatora (`stripe` — id, status, kwota, waluta, livemode).
 *
 * Sonda braku Z-1 (klucz Stripe TEST w env procesu):
 *  - brak klucza                → `NEEDS-LIVE-RUN` (`probe: z1_key_missing`)
 *  - klucz nie-testowy (`sk_live`) → `NEEDS-LIVE-RUN` (`probe: z1_key_not_test`) — nigdy żywy PSP
 *  - 401 z API Stripe           → `NEEDS-LIVE-RUN` (`probe: z1_unauthorized`)
 * Żadna z sond nie daje `PASS`. Klucz nie trafia do wyniku ani do błędu.
 *
 * Fix r2: cel weryfikacji (`purpose`). Dla `refund_confirmed` z referencją
 * PaymentIntentu (`pi_…`, bo EVIDENCE_BINDING wiąże ją z `payment_intent_id`)
 * sam status PI NIE dowodzi zwrotu — weryfikator odpytuje `/v1/refunds?payment_intent=…`
 * i daje `PASS` wyłącznie, gdy istnieje zwrot `succeeded`/`pending`; inaczej
 * `FAIL stripe_no_refund_for_payment_intent`. Porażka przejściowa PSP (timeout,
 * brak odpowiedzi, 429, 5xx) jest oznaczona `transient: true`.
 */
export const RECOVERY_STRIPE_TEST_KEY_ENV_VAR = "GP_RECOVERY_STRIPE_TEST_KEY" as const
export const STRIPE_API_BASE = "https://api.stripe.com/v1" as const

export type StripeReferenceKind = "refund" | "payment_intent"
export type StripeVerificationPurpose = "refund_confirmed" | "funds_recovered"

export type StripeVerifierFetch = (
  url: string,
  init: { method: "GET"; headers: Record<string, string>; signal?: AbortSignal }
) => Promise<{ status: number; json: () => Promise<unknown> }>

export type StripeVerifierResult =
  | {
      verdict: "PASS"
      reference: string
      kind: StripeReferenceKind
      stripe: { id: string; object: string; status: string | null; amount: number | null; currency: string | null; livemode: boolean }
      /** Fix r2: zwroty PI potwierdzające `refund_confirmed` (id, status, kwota). */
      refunds?: Array<{ id: string; status: string | null; amount: number | null }>
    }
  | {
      verdict: "FAIL"
      reference: string
      kind: StripeReferenceKind | null
      reason: string
      http_status?: number
      stripe?: Record<string, unknown>
      /** Fix r2: porażka przejściowa PSP (do ponowienia), nie zaprzeczenie faktu. */
      transient?: true
    }
  | { verdict: "NEEDS-LIVE-RUN"; reference: string; probe: "z1_key_missing" | "z1_key_not_test" | "z1_unauthorized"; http_status?: number }

export function referenceKind(reference: string): StripeReferenceKind | null {
  if (/^re_[A-Za-z0-9]+$/.test(reference)) return "refund"
  if (/^pi_[A-Za-z0-9]+$/.test(reference)) return "payment_intent"
  return null
}

/** Jedyny status zwrotu, który potwierdza `refund_confirmed` (fix r3, codex F1). */
export const CONFIRMED_REFUND_STATUS = "succeeded" as const

const PASS_STATUSES: Record<StripeReferenceKind, readonly string[]> = {
  refund: ["succeeded", "pending"],
  payment_intent: ["succeeded", "canceled", "requires_capture"],
}

export async function verifyStripeReference(
  reference: string,
  deps: { env?: NodeJS.ProcessEnv; fetch?: StripeVerifierFetch; timeoutMs?: number; purpose?: StripeVerificationPurpose } = {}
): Promise<StripeVerifierResult> {
  const env = deps.env ?? process.env
  const key = env[RECOVERY_STRIPE_TEST_KEY_ENV_VAR]?.trim()
  if (!key) return { verdict: "NEEDS-LIVE-RUN", reference, probe: "z1_key_missing" }
  if (!key.startsWith("sk_test_") && !key.startsWith("rk_test_")) {
    return { verdict: "NEEDS-LIVE-RUN", reference, probe: "z1_key_not_test" }
  }
  const kind = referenceKind(reference)
  if (!kind) return { verdict: "FAIL", reference, kind: null, reason: "unrecognized_reference" }
  const fetchImpl = deps.fetch ?? (globalThis.fetch as unknown as StripeVerifierFetch)
  const get = async (
    url: string
  ): Promise<{ ok: true; status: number; body: Record<string, unknown> } | { ok: false; reason: string }> => {
    const controller = new AbortController()
    const timer = setTimeout(() => controller.abort(), deps.timeoutMs ?? 10_000)
    try {
      const res = await fetchImpl(url, { method: "GET", headers: { authorization: `Bearer ${key}` }, signal: controller.signal })
      const body = res.status === 401 ? {} : ((await res.json().catch(() => ({}))) as Record<string, unknown>)
      return { ok: true, status: res.status, body }
    } catch (err) {
      const name = err instanceof Error ? err.name : ""
      return { ok: false, reason: name === "AbortError" ? "stripe_timeout" : "stripe_no_response" }
    } finally {
      clearTimeout(timer)
    }
  }
  const httpFail = (status: number): StripeVerifierResult =>
    status === 429 || status >= 500
      ? { verdict: "FAIL", reference, kind, reason: "stripe_http_error", http_status: status, transient: true }
      : { verdict: "FAIL", reference, kind, reason: "stripe_http_error", http_status: status }

  const path = kind === "refund" ? "refunds" : "payment_intents"
  const res = await get(`${STRIPE_API_BASE}/${path}/${encodeURIComponent(reference)}`)
  if (!res.ok) return { verdict: "FAIL", reference, kind, reason: res.reason, transient: true }
  if (res.status === 401) return { verdict: "NEEDS-LIVE-RUN", reference, probe: "z1_unauthorized", http_status: 401 }
  const body = res.body
  if (res.status === 404) return { verdict: "FAIL", reference, kind, reason: "stripe_reference_not_found", http_status: 404 }
  if (res.status < 200 || res.status >= 300) return httpFail(res.status)
  const stripe = {
    id: String(body.id ?? ""),
    object: String(body.object ?? ""),
    status: typeof body.status === "string" ? body.status : null,
    amount: typeof body.amount === "number" ? body.amount : null,
    currency: typeof body.currency === "string" ? body.currency : null,
    livemode: body.livemode === true,
  }
  if (stripe.id !== reference) return { verdict: "FAIL", reference, kind, reason: "stripe_id_mismatch", stripe }
  if (stripe.livemode) return { verdict: "FAIL", reference, kind, reason: "stripe_livemode_object", stripe }
  if (!stripe.status || !PASS_STATUSES[kind].includes(stripe.status)) {
    return { verdict: "FAIL", reference, kind, reason: `stripe_status_${stripe.status ?? "missing"}`, stripe }
  }
  // Fix r3 (codex F1): `refund_confirmed` jest dowodem terminalnym — zwrot `pending`
  // może jeszcze przejść w `failed`, więc potwierdza wyłącznie `succeeded`.
  if (deps.purpose === "refund_confirmed" && kind === "refund" && stripe.status !== CONFIRMED_REFUND_STATUS) {
    return { verdict: "FAIL", reference, kind, reason: `stripe_refund_not_confirmed_${stripe.status}`, stripe }
  }
  if (deps.purpose === "refund_confirmed" && kind === "payment_intent") {
    // Fix r2: status PI nie dowodzi zwrotu — wymagany realny zwrot tego PI.
    const list = await get(`${STRIPE_API_BASE}/refunds?payment_intent=${encodeURIComponent(reference)}&limit=100`)
    if (!list.ok) return { verdict: "FAIL", reference, kind, reason: list.reason, stripe, transient: true }
    if (list.status === 401) return { verdict: "NEEDS-LIVE-RUN", reference, probe: "z1_unauthorized", http_status: 401 }
    if (list.status < 200 || list.status >= 300) return httpFail(list.status)
    const data = Array.isArray(list.body.data) ? (list.body.data as Array<Record<string, unknown>>) : []
    const refunds = data
      .filter((r) => r.payment_intent === undefined || r.payment_intent === reference)
      .filter((r) => r.livemode !== true)
      .map((r) => ({
        id: String(r.id ?? ""),
        status: typeof r.status === "string" ? r.status : null,
        amount: typeof r.amount === "number" ? r.amount : null,
      }))
      .filter((r) => r.status === CONFIRMED_REFUND_STATUS && (r.amount ?? 0) > 0)
    if (refunds.length === 0) return { verdict: "FAIL", reference, kind, reason: "stripe_no_refund_for_payment_intent", stripe }
    return { verdict: "PASS", reference, kind, stripe, refunds }
  }
  return { verdict: "PASS", reference, kind, stripe }
}
