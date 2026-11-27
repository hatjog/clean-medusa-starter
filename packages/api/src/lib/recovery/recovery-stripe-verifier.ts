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
 */
export const RECOVERY_STRIPE_TEST_KEY_ENV_VAR = "GP_RECOVERY_STRIPE_TEST_KEY" as const
export const STRIPE_API_BASE = "https://api.stripe.com/v1" as const

export type StripeReferenceKind = "refund" | "payment_intent"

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
    }
  | { verdict: "FAIL"; reference: string; kind: StripeReferenceKind | null; reason: string; http_status?: number; stripe?: Record<string, unknown> }
  | { verdict: "NEEDS-LIVE-RUN"; reference: string; probe: "z1_key_missing" | "z1_key_not_test" | "z1_unauthorized"; http_status?: number }

export function referenceKind(reference: string): StripeReferenceKind | null {
  if (/^re_[A-Za-z0-9]+$/.test(reference)) return "refund"
  if (/^pi_[A-Za-z0-9]+$/.test(reference)) return "payment_intent"
  return null
}

const PASS_STATUSES: Record<StripeReferenceKind, readonly string[]> = {
  refund: ["succeeded", "pending"],
  payment_intent: ["succeeded", "canceled", "requires_capture"],
}

export async function verifyStripeReference(
  reference: string,
  deps: { env?: NodeJS.ProcessEnv; fetch?: StripeVerifierFetch; timeoutMs?: number } = {}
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
  const path = kind === "refund" ? "refunds" : "payment_intents"
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), deps.timeoutMs ?? 10_000)
  let res: { status: number; json: () => Promise<unknown> }
  try {
    res = await fetchImpl(`${STRIPE_API_BASE}/${path}/${encodeURIComponent(reference)}`, {
      method: "GET",
      headers: { authorization: `Bearer ${key}` },
      signal: controller.signal,
    })
  } catch (err) {
    const name = err instanceof Error ? err.name : ""
    return { verdict: "FAIL", reference, kind, reason: name === "AbortError" ? "stripe_timeout" : "stripe_no_response" }
  } finally {
    clearTimeout(timer)
  }
  if (res.status === 401) return { verdict: "NEEDS-LIVE-RUN", reference, probe: "z1_unauthorized", http_status: 401 }
  const body = (await res.json().catch(() => ({}))) as Record<string, unknown>
  if (res.status === 404) return { verdict: "FAIL", reference, kind, reason: "stripe_reference_not_found", http_status: 404 }
  if (res.status < 200 || res.status >= 300) {
    return { verdict: "FAIL", reference, kind, reason: "stripe_http_error", http_status: res.status }
  }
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
  return { verdict: "PASS", reference, kind, stripe }
}
