import { tryFromPgNumeric } from "./numeric-minor"
import { createHmac, timingSafeEqual } from "node:crypto"
import { resolveRuntimeInstanceId } from "../market-context"

import {
  assertEventEnvelopeMatchesContract,
  type GpEventEnvelope,
} from "../../modules/gp-core/market-lifecycle-events"
import type { PaymentIntentSucceededPayload } from "../../workflows/entitlements/live-issue-from-payment-intent"

/**
 * stripe-payment-intent-event.ts — Story 3.3 (v1.11.0 Epic 3) — warstwa CIENKIEGO
 * webhooka Path Y (AC1): weryfikacja sygnatury Stripe + budowa/walidacja envelope
 * `gp.stripe.payment_intent_succeeded.v1` (kontrakt Story 3.1).
 *
 * ZERO biznes-logiki: ten moduł NIE tworzy entitlementu, NIE woła service'ów
 * domenowych, NIE czyta/zapisuje DB. Webhook = signature verify + emit; cała
 * logika issue jest w `@MedusaSubscriber` (`subscribers/voucher-live-issue.ts`),
 * Path Y (ADR-118, ADR-137 DEC pkt 2).
 *
 * NFR4: envelope jest walidowany WZGLĘDEM kontraktu Story 3.1
 * (`specs/contracts/events/schemas/payloads/gp.stripe.payment_intent_succeeded.v1.schema.json`
 * + `envelope.v1.schema.json`) przez `assertEventEnvelopeMatchesContract` — brak
 * referencji do schematu = blokada review; tu referencja jest egzekwowana w runtime.
 */

export const PAYMENT_INTENT_SUCCEEDED_EVENT =
  "gp.stripe.payment_intent_succeeded.v1" as const

/** Tolerancja znacznika czasu sygnatury Stripe (sekundy) — replay/skew guard. */
export const STRIPE_SIGNATURE_TIMESTAMP_TOLERANCE_S = 300

export type StripeSignatureResult = { ok: true } | { ok: false; reason: string }

/**
 * Weryfikuje sygnaturę webhooka Stripe (schemat `t=<ts>,v1=<hex-hmac>`):
 * HMAC-SHA256 nad `"<ts>.<rawBody>"` kluczem `webhookSecret`, porównanie
 * `timingSafeEqual`. Odrzuca brak/malformed nagłówek, timestamp poza tolerancją
 * oraz niezgodny podpis. Czysta funkcja (bez I/O, bez stanu).
 *
 * `nowMs` wstrzykiwalny dla determinizmu testów (domyślnie czas systemowy).
 */
export function verifyStripeSignature(
  rawBody: Buffer,
  sigHeader: string | undefined,
  webhookSecret: string,
  nowMs: number = Date.now()
): StripeSignatureResult {
  if (!sigHeader) return { ok: false, reason: "missing_signature_header" }
  if (!webhookSecret) return { ok: false, reason: "webhook_secret_unset" }

  const parts: Record<string, string[]> = {}
  for (const part of sigHeader.split(",")) {
    const eqIdx = part.indexOf("=")
    if (eqIdx === -1) continue
    const k = part.slice(0, eqIdx)
    const v = part.slice(eqIdx + 1)
    parts[k] = [...(parts[k] ?? []), v]
  }

  const timestamp = parts["t"]?.[0]
  const v1Sigs = parts["v1"] ?? []
  if (!timestamp || v1Sigs.length === 0) {
    return { ok: false, reason: "malformed_signature_header" }
  }

  const tsNum = Number.parseInt(timestamp, 10)
  if (
    Number.isNaN(tsNum) ||
    Math.abs(nowMs / 1000 - tsNum) > STRIPE_SIGNATURE_TIMESTAMP_TOLERANCE_S
  ) {
    return { ok: false, reason: "timestamp_out_of_tolerance" }
  }

  const signedPayload = Buffer.from(`${timestamp}.${rawBody.toString("utf8")}`)
  const expectedHmac = createHmac("sha256", webhookSecret)
    .update(signedPayload)
    .digest()

  for (const sig of v1Sigs) {
    try {
      const sigBuf = Buffer.from(sig, "hex")
      if (sigBuf.length === expectedHmac.length && timingSafeEqual(sigBuf, expectedHmac)) {
        return { ok: true }
      }
    } catch {
      // nieprawidłowy hex — próbuj kolejnego v1
    }
  }
  return { ok: false, reason: "signature_mismatch" }
}

/** Minimalny kształt Stripe `payment_intent.succeeded` event (PSP-level). */
export type StripePaymentIntentEvent = {
  id?: string
  type?: string
  created?: number
  data?: {
    object?: {
      id?: string
      amount?: number
      amount_received?: number
      currency?: string
      created?: number
      metadata?: Record<string, unknown> | null
    }
  }
}

export class StripeEventMappingError extends Error {
  constructor(message: string) {
    super(message)
    this.name = "StripeEventMappingError"
  }
}

/**
 * Fakty tożsamościowe odczytane WPROST z `payment_intent.metadata` — bez żadnego
 * I/O. Pozwalają wołającemu rozstrzygnąć, czy w ogóle musi sięgać do bazy po
 * powiązanie (Story 5.1 AC4): checkout, który zdążył ostemplować metadata, jest
 * obsługiwany bez ani jednego zapytania.
 *
 * `session_id` jest tu polem pierwszej klasy, bo w praktyce to JEDYNE, co niesie
 * PaymentIntent utworzony przez sesję płatności — sesja powstaje, zanim
 * zamówienie zaczyna istnieć.
 */
export type StripePaymentIntentIdentifiers = {
  payment_intent_id: string | null
  order_id: string | null
  market_id: string | null
  instance_id: string | null
  session_id: string | null
}

export function readPaymentIntentIdentifiers(
  event: StripePaymentIntentEvent
): StripePaymentIntentIdentifiers {
  const pi = event.data?.object ?? {}
  const metadata = (pi.metadata ?? {}) as Record<string, unknown>
  return {
    payment_intent_id: readString(pi.id) ?? null,
    order_id: readString(metadata.order_id) ?? readString(metadata.gp_order_id) ?? null,
    market_id: readString(metadata.market_id) ?? readString(metadata.gp_market_id) ?? null,
    instance_id: readString(metadata.instance_id) ?? null,
    session_id:
      readString(metadata.session_id) ?? readString(metadata.gp_session_id) ?? null,
  }
}

/**
 * Fakty rozwiązane POZA metadata (Story 5.1 AC4, decyzja PO 2026-07-28 wariant B):
 * `order_id`/`market_id` wyliczone z powiązania płatność→zamówienie.
 *
 * Kontrakt `gp.stripe.payment_intent_succeeded.v1` wymaga, żeby payload je
 * ZAWIERAŁ — nie narzuca, skąd pochodzą.
 *
 * PIERWSZEŃSTWO (Story 3.3 / ADR-190, amendment ADR-166): gdy wołający poda
 * `resolved.order_id` / `resolved.market_id`, WYGRYWA ON, a metadata są
 * fallbackiem. Powód jest kardynalny, nie kosmetyczny: jedno
 * `payment_intent.succeeded` Mercur obejmuje N zamówień (po jednym na sellera),
 * a `metadata` niesie CO NAJWYŻEJ JEDNO `order_id`. Wołający (route Path Y)
 * iteruje po wyniku rezolucji linku i buduje N kopert; przy pierwszeństwie
 * metadanych każda iteracja dostawała TO SAMO `order_id`, więc N kopert miało
 * IDENTYCZNY `idempotency_key` — dedupe `event_processed` zjadał wszystkie poza
 * pierwszą i drugi sprzedawca nie dostawał wystawienia. Dodatkowo `metadata` są
 * mutowalne z zewnątrz (Stripe API), więc nie mogą przebijać faktu wyliczonego
 * z powiązania payment_session→order.
 */
export type ResolvedPaymentIntentFacts = {
  order_id?: string | null
  market_id?: string | null
  /**
   * Instancja runtime ze ŹRÓDŁA SERWEROWEGO (`GP_INSTANCE_ID`, Story 3.1
   * C3-SEC-002). Nigdy z `payment_intent.metadata` — metadata są mutowalne
   * z zewnątrz przez Stripe API i nie mogą wybierać instancji na granicy RLS.
   */
  instance_id?: string | null
}

/**
 * Buduje i WALIDUJE envelope `gp.stripe.payment_intent_succeeded.v1` z faktu
 * Stripe (kontrakt Story 3.1, envelope.v1). Mapowanie minimalne, audytowalne —
 * BEZ raw provider error / sekretów (zgodnie z payload-schema). `order_id` i
 * `market_id` pochodzą z `resolved` (fakty wyliczone przez wołającego z
 * powiązania płatność→zamówienie; Story 5.1 AC4, ADR-190), a `payment_intent.metadata`
 * są FALLBACKIEM na wypadek, gdy wołający nic nie przekazał. `instance_id`
 * pochodzi wyłącznie ze źródła serwerowego (`resolved.instance_id` albo
 * `GP_INSTANCE_ID`), nigdy z metadata ani z domyślki. Rzuca `StripeEventMappingError` przy
 * brakach / złym typie.
 *
 * Dlaczego `resolved` w ogóle istnieje: sesja płatności powstaje ZANIM zamówienie
 * zaczyna istnieć, więc PaymentIntent realnego zakupu niesie w metadata wyłącznie
 * `session_id`. Wariant „wymagaj order_id w metadata" oznaczał w praktyce 400 na
 * każdym prawdziwym zakupie (zmierzone 2026-07-28). Kontrakt zdarzenia jest
 * NIENARUSZONY — zmienia się źródło faktu, nie schemat.
 *
 * `now` wstrzykiwalny (determinizm testów). Walidacja kontraktu jest TWARDA:
 * niezgodny payload/envelope ⇒ wyjątek (NFR4), webhook zwróci 400 i NIE wyemituje.
 */
export function buildPaymentIntentSucceededEnvelope(
  event: StripePaymentIntentEvent,
  now: Date = new Date(),
  resolved: ResolvedPaymentIntentFacts = {}
): GpEventEnvelope<PaymentIntentSucceededPayload> {
  if (event.type !== "payment_intent.succeeded") {
    throw new StripeEventMappingError(
      `nieobsługiwany typ Stripe event: ${event.type ?? "unknown"}`
    )
  }
  const pi = event.data?.object ?? {}
  const paymentIntentId = readString(pi.id)
  if (!paymentIntentId) {
    throw new StripeEventMappingError("payment_intent.id wymagany")
  }
  const metadata = (pi.metadata ?? {}) as Record<string, unknown>
  // ADR-190: wynik rezolucji PRZED metadata (metadata = fallback). Kolejność
  // `??` jest tu semantyką kardynalności, nie stylem — patrz docstring typu
  // `ResolvedPaymentIntentFacts`. Bramka:
  // _grow/tools/validate_stripe_purchase_correlation.py (kontrola A).
  const orderId =
    readString(resolved.order_id) ??
    readString(metadata.order_id) ??
    readString(metadata.gp_order_id)
  if (!orderId) {
    throw new StripeEventMappingError(
      `payment_intent ${paymentIntentId} bez order_id — ani w metadata, ani z ` +
        "powiązania payment_session→order (precondition live-issue)"
    )
  }
  const currency = readString(pi.currency)?.toUpperCase()
  if (!currency) {
    throw new StripeEventMappingError(`payment_intent ${paymentIntentId} bez currency`)
  }
  const amountMinor = readNonNegativeInt(pi.amount_received ?? pi.amount)
  if (amountMinor === null) {
    throw new StripeEventMappingError(
      `payment_intent ${paymentIntentId} bez nieujemnego amount`
    )
  }
  // Story 3.1 C3-SEC-002 (zamyka też 3-6-C5-N002): instancja wyłącznie ze
  // źródła serwerowego, bez domyślnego "gp" i bez metadata PaymentIntentu —
  // kontrakt `lib/market-context.ts` zabrania domyślnej instancji na granicy RLS.
  const instanceId =
    readString(resolved.instance_id) ?? resolveRuntimeInstanceId()
  if (!instanceId) {
    throw new StripeEventMappingError(
      `payment_intent ${paymentIntentId} bez instance_id — GP_INSTANCE_ID ` +
        "nie jest skonfigurowany (brak domyślnej instancji na granicy RLS)"
    )
  }
  // ADR-190: jak wyżej — `resolved` przed metadata (kontrola A bramki).
  const marketId =
    readString(resolved.market_id) ??
    readString(metadata.market_id) ??
    readString(metadata.gp_market_id)
  if (!marketId) {
    throw new StripeEventMappingError(
      `payment_intent ${paymentIntentId} bez market_id — ani w metadata, ani ` +
        "z kontekstu zamówienia (ontologia 3.2)"
    )
  }

  const pspOccurredAt = new Date(
    (pi.created ?? event.created ?? Math.floor(now.getTime() / 1000)) * 1000
  ).toISOString()

  const payload: PaymentIntentSucceededPayload = {
    payment_intent_id: paymentIntentId,
    order_id: orderId,
    currency,
    amount_minor: amountMinor,
    psp_occurred_at: pspOccurredAt,
  }

  const envelope: GpEventEnvelope<PaymentIntentSucceededPayload> = {
    schema_version: "1",
    event_type: PAYMENT_INTENT_SUCCEEDED_EVENT,
    occurred_at: now.toISOString(),
    actor: "system",
    scope: {
      instance_id: instanceId,
      market_id: marketId,
      vendor_id: null,
      location_id: null,
    },
    // ADR-166: jedna płatność Mercur może utworzyć N zamówień (per seller),
    // więc jednostką issuance jest para PI + order, nie sam PaymentIntent.
    idempotency_key:
      `${marketId}:${paymentIntentId}:${orderId}:payment_intent_succeeded`,
    // ADR-190 (AD-16): `correlation_id` niesie `payment_intent_id` — to JEDYNE
    // pole koperty, które wiąże N kopert jednego zakupu. `order_id` jest już w
    // `payload.order_id` i różni się między kopertami, więc jako correlation nie
    // korelował niczego. `envelope.v1` ma `additionalProperties: false`, więc
    // osobne pole klucza zakupu nie jest dostępne (nośnikiem jest kolumna
    // `event_processed.purchase_key`). Bramka: kontrola B.
    correlation_id: paymentIntentId,
    payload,
  }
  if (event.id) {
    envelope.causation_id = `stripe:webhook:${event.id}`
  }

  // NFR4 — TWARDA walidacja względem kontraktu Story 3.1 (envelope.v1 + payload).
  assertEventEnvelopeMatchesContract<PaymentIntentSucceededPayload>(
    envelope,
    PAYMENT_INTENT_SUCCEEDED_EVENT
  )
  return envelope
}

function readString(value: unknown): string | undefined {
  return typeof value === "string" && value.trim() ? value.trim() : undefined
}

function readNonNegativeInt(value: unknown): number | null {
  if (typeof value !== "number" || !Number.isFinite(value)) return null
  const exact = tryFromPgNumeric(value)
  return exact !== null && exact >= 0 ? exact : null
}
