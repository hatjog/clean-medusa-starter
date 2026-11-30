import { fromPgNumeric } from "../../../lib/payment/numeric-minor"
/**
 * refund-entitlement.ts — Story 4.3 (v1.11.0 Epic 4 / Wave 4 — lifecycle L4 refund).
 *
 * Operacja ZWROTU vouchera KWOTOWEGO — DWA rozłączne mechanizmy (po redeem 4.1 +
 * saldo/expiry 4.2), routujące tranzycję `<source> → REFUND_REQUESTED → REFUNDED`
 * przez JEDEN punkt okablowania (`wireEntitlementTransition`, 3.4):
 *
 *   (a) ODSTĄPIENIE 14 dni (AC1) — pełny zwrot niewykorzystanego w oknie ustawowym
 *       (`refund_window_days:14`, `requires_unused_entitlement:true`); prawo
 *       odstąpienia gaśnie WYŁĄCZNIE przy REDEEMED_FULL (reuse 4.1, art. 38 pkt 1).
 *       Po oknie ⇒ FAIL-CLOSED; po jakimkolwiek redeem ⇒ kieruje do (b).
 *   (b) ZWROT SALDA (AC2) — zwracana niewykorzystana część `remaining` (stan ze
 *       Story 4.1), dozwolony także po partial (art. 385¹ KC).
 *
 * Copy rozróżnia (a)/(b) (FR17/UX-DR-14); RODO art. 26 carry-forward przez istniejący
 * kontrakt DSAR (AC3, ADR-069) — patrz `entitlement-refund.ts` (czysta logika).
 *
 * KRYTYCZNE — posting derecognition FAIL-CLOSED (ADR-139 §Granice):
 *   posting profile `voucher_liability_only_v1` NIE zna `REFUNDED` (lifecycle =
 *   ISSUED/REDEEMED/EXPIRED→BREAKAGE). Refund derecognition = **NO posting + alarm,
 *   wymaga OSOBNEGO ADR**. Operacja NIE przekazuje payloadu postingu do hooka —
 *   tranzycja → REFUNDED przechodzi przez okablowanie 3.4 dla EVENT + AUDIT (gated,
 *   audit-only/no-op), a derecognition finansowy jest DEFEROWANY architektonicznie
 *   (`RefundPostingDeferral` — emitowany jako alarm + utrwalony w audycie). NIE
 *   wymyślamy księgowania (task §KRYTYCZNA GRANICA).
 *
 * IDEMPOTENCJA: `REFUNDED` jest terminalnym stanem-markerem (replay ⇒ no-op, ZERO
 * podwójnego zwrotu / podwójnej tranzycji). `refund_id` jest dyskryminatorem audytu
 * refundu (ON CONFLICT DO NOTHING) i seamem idempotencji zwrotu płatności
 * (`buildPaymentRefundIdempotencyKey`, Stripe NIE aktywowany — scope window).
 *
 * FAIL-CLOSED: niedozwolona tranzycja refund (nielegalny stan / typ) odrzucona PRZED
 * jakimkolwiek efektem ubocznym (`assertTransition` w okablowaniu 3.4 + guardy tu).
 *
 * GRANICE (E4): refund (extend = 4.4, transfer = 4.5). NIE flipuje `runtime_enabled`
 * (zostaje false, flip = E6/P6). NIE rusza hard-gate'ów MPV/SUBSCRIPTION. NIE buduje
 * cross-vendor wallet ani nowego kanału DSAR.
 *
 * Podstawa normatywna (NFR4 — referencja, NIE autorstwo): ADR-069 (DSAR carry-forward),
 * ADR-139 (§Granice refund-after-redeem fail-closed; D5 governed activation), ADR-133
 * (separacja entitlement↔money), ADR-134/136 (hard-gate'y MPV/SUBSCRIPTION — off).
 */


import {
  EntitlementInstanceState,
  EntitlementType,
  ALLOWED_ENTITLEMENT_TRANSITIONS,
  snapshotPolicy,
  type EntitlementPolicySnapshot,
} from "../models/entitlement"
import type { VatClassification } from "../vat-resolver"
import type { RefundChannel } from "../entitlement-boundary"
import {
  wireEntitlementTransitionPersisted,
  type TransitionScope,
  type TransitionActor,
  type TransitionAuditEnvelope,
  type TransitionEventEnvelope,
  type TransitionPostingResult,
  type TransitionLedgerWriter,
  type PostingActivationGate,
} from "../entitlement-transition-wiring"
import {
  decideVoucherCodeInvalidation,
  invalidateVoucherCode,
  type VoucherCodeInvalidationResult,
} from "../voucher-code-state"
import type { VoucherStatus } from "../models/types"
import {
  determineRefundMechanism,
  resolveRefundChannel,
  resolveRefundWindowDays,
  buildRefundCopy,
  buildDsarCarryForward,
  buildRefundPostingDeferral,
  buildPaymentRefundIdempotencyKey,
  type RefundMechanism,
  type RefundCopy,
  type DsarCarryForward,
  type RefundPostingDeferral,
} from "../entitlement-refund"
import { resolveMoneyPathPgPool } from "../../../lib/rls-connection-source"
import { requireRuntimeInstanceId } from "../../../lib/runtime-instance-identity"
import {
  appendStateEventOnClient,
  requireEnvelopeMarketId,
  resolveProducerEventBus,
} from "../state-event-producer"

// ──────────────────────────────────────────────────────────────────────────
// Stany źródłowe legalne dla ścieżki refund (z grafu, NIE hardcode)
// ──────────────────────────────────────────────────────────────────────────

/**
 * Stany, z których `→ REFUND_REQUESTED` jest legalną krawędzią (D-5: ACTIVE,
 * REDEEMED_PARTIAL, REDEEMED_FULL, SETTLED, EXPIRED) PLUS sam `REFUND_REQUESTED`
 * (gdy refund już zażądany — finalizacja → REFUNDED). Derywowane z grafu (dryf
 * taksonomii automatycznie zwęża/rozszerza zbiór; NIGDY nielegalna tranzycja).
 */
export const REFUND_SOURCE_STATES: ReadonlySet<EntitlementInstanceState> =
  new Set([
    ...(
      Object.keys(ALLOWED_ENTITLEMENT_TRANSITIONS) as EntitlementInstanceState[]
    ).filter((from) =>
      ALLOWED_ENTITLEMENT_TRANSITIONS[from].includes(
        EntitlementInstanceState.REFUND_REQUESTED
      )
    ),
    EntitlementInstanceState.REFUND_REQUESTED,
  ])

/** Event type tranzycji refund (rich payload: mechanizm/kanał/DSAR/deferral). */
export const ENTITLEMENT_REFUNDED_EVENT_TYPE =
  "gp.entitlements.entitlement_refunded.v1" as const

// ──────────────────────────────────────────────────────────────────────────
// Błędy fail-closed
// ──────────────────────────────────────────────────────────────────────────

export class RefundEntitlementNotFoundError extends Error {
  constructor(id: string) {
    super(`entitlement_instance ${id} was not found`)
    this.name = "RefundEntitlementNotFoundError"
  }
}

/** Rzucany gdy entitlement nie jest w stanie/typie zdolnym do refundu (fail-closed). */
export class EntitlementNotRefundableError extends Error {
  constructor(message: string) {
    super(message)
    this.name = "EntitlementNotRefundableError"
  }
}

// ──────────────────────────────────────────────────────────────────────────
// Kontrakty wejścia / wyjścia
// ──────────────────────────────────────────────────────────────────────────

export type RefundEntitlementInput = {
  entitlement_id: string
  /** Klucz idempotencji refundu (dyskryminator audytu + seam zwrotu płatności). */
  refund_id: string
  /** Intencja mechanizmu: (a) `withdrawal` / (b) `balance`. */
  mechanism: RefundMechanism
  /**
   * Brutto CAŁEGO vouchera przy emisji (net+vat, minor units) — do detekcji
   * „niewykorzystany" (mechanizm a). Opcjonalne: gdy brak, czytane z
   * `voucher_redemption.issued_gross_minor` (po partial 4.1), inaczej = `remaining`
   * (voucher bez redempcji ⇒ całkowicie niewykorzystany).
   */
  issued_gross_minor?: number
  /** Waluta zwrotu (copy + seam płatności). Domyślnie PLN (bonbeauty). */
  currency?: string
  /** Moment emisji (start okna 14 dni). Domyślnie `created_at` wiersza. */
  issued_at?: Date
  /** Ontologia scope (FK 3.2). `market_id` wymagany (fail-loud NFR3). */
  market_id?: string | null
  sales_channel_id?: string | null
  vendor_id?: string | null
  location_id?: string | null
  /** Aktor tranzycji (envelope.v1). Domyślnie `customer` (klient inicjuje zwrot). */
  actor?: TransitionActor
  actor_hint?: string
  now?: Date
}

export type RefundEntitlementResult = {
  entitlement_id: string
  refund_id: string
  mechanism: RefundMechanism
  refund_channel: RefundChannel
  refunded_amount_minor: number
  currency: string
  /** true ⇒ voucher całkowicie niewykorzystany (redeemed-to-date = 0). */
  fully_unused: boolean
  /** AC3 4.1: prawo odstąpienia (art. 38 pkt 1) — gaśnie WYŁĄCZNIE przy REDEEMED_FULL. */
  withdrawal_right_extinguished: boolean
  new_state: EntitlementInstanceState.REFUNDED
  /** Copy rozróżniające (a)/(b) — podstawa + kwota NIGDY mylące (UX-DR-14). */
  copy: RefundCopy
  /** RODO art. 26 carry-forward — KONSUMUJE istniejący kontrakt DSAR (AC3). */
  dsar_carry_forward: DsarCarryForward
  /** Wynik posting hooka — `attempted:false` (BRAK payloadu, fail-closed ADR-139). */
  posting: TransitionPostingResult
  /** Marker fail-closed derecognition (ADR-139 §Granice) — wymaga osobnego ADR. */
  posting_deferred: RefundPostingDeferral
  /** Seam idempotencji zwrotu płatności (Stripe NIE aktywowany — scope window). */
  payment_refund_idempotency_key: string
  /** true ⇒ replay (stan był już REFUNDED) — ZERO podwójnego zwrotu/tranzycji. */
  idempotent: boolean
  /** true ⇒ 2× emit eventu zawiódł (best-effort; reconciliation 2.6). */
  emit_failed: boolean
}

/** Rich envelope refundu (audit + event) — mechanizm/kanał/DSAR/deferral. */
export type RefundLifecycleEnvelope = {
  schema_version: "1"
  event_type: typeof ENTITLEMENT_REFUNDED_EVENT_TYPE
  occurred_at: string
  actor: TransitionActor
  idempotency_key: string
  scope: TransitionScope
  payload: {
    entitlement_id: string
    refund_id: string
    mechanism: RefundMechanism
    refund_channel: RefundChannel
    refunded_amount_minor: number
    currency: string
    fully_unused: boolean
    withdrawal_right_extinguished: boolean
    copy: RefundCopy
    dsar_carry_forward: DsarCarryForward
    posting_deferred: RefundPostingDeferral
    payment_refund_idempotency_key: string
  }
}

/** Wiersz entitlementu potrzebny refundowi (podzbiór `entitlement_instance`). */
export type RefundableEntitlement = {
  id: string
  entitlement_type: EntitlementType
  state: EntitlementInstanceState
  remaining_amount: number | null
  policy_snapshot: EntitlementPolicySnapshot
  vat_classification: VatClassification | null
  issued_amount_currency?: string | null
  /** Moment emisji (start okna odstąpienia) — `created_at` lub kolumna emisji. */
  issued_at: Date | null
  market_id: string | null
  sales_channel_id: string | null
  vendor_id?: string | null
  location_id?: string | null
}

// ──────────────────────────────────────────────────────────────────────────
// Store / tx — granica persystencji (wzorzec expire/redeem-partial 4.1/4.2)
// ──────────────────────────────────────────────────────────────────────────

export interface RefundEntitlementTx {
  /** Story 4.3 (ADR-269 T3-A): koperta tranzycji jako wiersz outboxu w TEJ tx. */
  appendOutbox(event: TransitionEventEnvelope | RefundLifecycleEnvelope): Promise<unknown>
  getEntitlementForUpdate(id: string): Promise<RefundableEntitlement | null>
  /** Brutto emisji z `voucher_redemption` (po partial 4.1). Null ⇒ brak redempcji. */
  findIssuedGross(entitlementId: string): Promise<number | null>
  /** Zmiana stanu (bez salda) — kroki `<source>→REFUND_REQUESTED→REFUNDED`. */
  updateEntitlementState(
    id: string,
    fromState: EntitlementInstanceState,
    toState: EntitlementInstanceState,
    now: Date
  ): Promise<void>
  /** Append-only audit tranzycji (w obrębie tej tx — atomowy ze zmianą stanu). */
  appendAudit(audit: TransitionAuditEnvelope): Promise<void>
  /**
   * Append-only rich audit refundu (ON CONFLICT (id) DO NOTHING — id = refund
   * idempotency_key). `inserted:false` ⇒ refund o tym `refund_id` już utrwalony.
   */
  appendRefundEvent(
    envelope: RefundLifecycleEnvelope
  ): Promise<{ inserted: boolean }>
  /**
   * Odczyt oryginalnej koperty rich-audytu refundu (replay L1/M2 — oryginalne
   * wartości i refund_id). Null ⇒ brak utrwalonego refundu dla entitlementu.
   */
  findRefundEnvelope(
    entitlementId: string
  ): Promise<RefundLifecycleEnvelope | null>
  /**
   * Zerowanie remaining_amount przy przejściu do REFUNDED (defense-in-depth L2).
   * Stan terminalny ⇒ saldo = 0 (spójność stan↔saldo, reconciliation/raportowanie).
   */
  zeroRemainingAmount(id: string): Promise<void>
  /**
   * v1.15.0 Story 5.9 (FR-12, AD-17): unieważnienie STANU KODU vouchera —
   * w TEJ SAMEJ transakcji co zmiana stanu uprawnienia.
   *
   * Metoda należy do `Tx`, a nie do `Store`, właśnie dlatego, że atomowość ma
   * być własnością transakcji: implementacja PG woła jedynego producenta
   * (`voucher-code-state.ts`) na `client`-cie tej transakcji i nie otwiera
   * własnej. Rozdzielenie tego zapisu na drugą transakcję przewraca test
   * atomowości — i o to chodzi.
   */
  invalidateVoucherCode(input: {
    entitlement_id: string
    to_state: EntitlementInstanceState
    now: Date
  }): Promise<VoucherCodeInvalidationResult>
}

export interface RefundEntitlementStore {
  withTransaction<T>(fn: (tx: RefundEntitlementTx) => Promise<T>): Promise<T>
}

export type RefundEntitlementEventEmitter = {
  emit: (
    event: TransitionEventEnvelope | RefundLifecycleEnvelope
  ) => Promise<void>
}

/** Sink alarmu deferralu refund postingu (ADR-139 §Granice). Best-effort. */
export type RefundPostingDeferralSink = {
  alarm: (deferral: RefundPostingDeferral, ctx: { entitlement_id: string; refund_id: string }) => Promise<void>
}

export type RefundEntitlementDeps = {
  store: RefundEntitlementStore
  events: RefundEntitlementEventEmitter
  /**
   * Bramka aktywacji postingu (ADR-139 D5). Domyślnie `defaultPostingActivationGate()`
   * = REALNA `runtime_enabled` (false). UWAGA: refund NIE przekazuje payloadu
   * postingu (fail-closed ADR-139 §Granice), więc hook jest `attempted:false`
   * NIEZALEŻNIE od bramki — bramka jest tu wyłącznie dla parytetu API z 4.1/4.2.
   */
  postingActivation?: PostingActivationGate
  /** Idempotentny writer ledgera (2.6) — parytet API; refund NIE księguje (deferral). */
  ledgerWriter?: TransitionLedgerWriter
  /** Opcjonalny sink alarmu deferralu (telemetria LNE). Brak ⇒ alarm tylko w wyniku. */
  deferralSink?: RefundPostingDeferralSink
  clock?: () => Date
}

// ──────────────────────────────────────────────────────────────────────────
// Operacja refund (dwa mechanizmy, idempotentna, posting fail-closed)
// ──────────────────────────────────────────────────────────────────────────

export class RefundEntitlementOperation {
  constructor(private readonly deps: RefundEntitlementDeps) {}

  async refund(
    input: RefundEntitlementInput
  ): Promise<RefundEntitlementResult> {
    const now = input.now ?? this.deps.clock?.() ?? new Date()
    const currency = input.currency ?? "PLN"
    if (!input.refund_id) {
      throw new EntitlementNotRefundableError(
        "refund: refund_id wymagany (idempotency key + seam zwrotu płatności)"
      )
    }
    const paymentRefundKey = buildPaymentRefundIdempotencyKey(
      input.entitlement_id,
      input.refund_id
    )

    const txOut = await this.deps.store.withTransaction(async (tx) => {
      const ent = await tx.getEntitlementForUpdate(input.entitlement_id)
      if (!ent) throw new RefundEntitlementNotFoundError(input.entitlement_id)

      // ── Bariera DOMENY idempotencji (replay) ───────────────────────────────
      // REFUNDED jest terminalnym markerem: replay widzi REFUNDED ⇒ no-op (ZERO
      // ponownej tranzycji/eventu/zwrotu). Tranzycja jest jednokierunkowa.
      if (ent.state === EntitlementInstanceState.REFUNDED) {
        // L1/M2: odczytaj oryginalną kopertę — używana do weryfikacji refund_id (M2)
        // i zwracania oryginalnych wartości na ścieżce replay (L1).
        const originalEnvelope = await tx.findRefundEnvelope(ent.id)
        return { kind: "replay" as const, ent, originalEnvelope }
      }

      // Scope: voucher KWOTOWY z saldem `remaining` (spójnie z redeem 4.1 / expire 4.2).
      if (ent.entitlement_type !== EntitlementType.VOUCHER_AMOUNT) {
        throw new EntitlementNotRefundableError(
          `refund: entitlement ${ent.id} nie jest VOUCHER_AMOUNT ` +
            `(typ=${ent.entitlement_type}); refund kwotowy poza zakresem`
        )
      }
      // Tylko legalne źródła ścieżki refund (D-5, fail-closed PRZED efektami).
      if (!REFUND_SOURCE_STATES.has(ent.state)) {
        throw new EntitlementNotRefundableError(
          `refund: entitlement ${ent.id} w stanie ${ent.state} nie ma legalnej ` +
            `ścieżki → REFUND_REQUESTED → REFUNDED (dozwolone źródła: ` +
            `${[...REFUND_SOURCE_STATES].join(", ")})`
        )
      }

      // ── Fail-loud na brakującym market_id (NFR3 per-market izolacja) ───────
      const resolvedMarketId = input.market_id ?? ent.market_id
      if (resolvedMarketId == null || resolvedMarketId === "") {
        throw new EntitlementNotRefundableError(
          `refund: entitlement ${ent.id} — brak market_id; wymagane jawne market_id ` +
            `dla izolacji per-market (NFR3, fail-loud). Uzupełnij w wierszu lub callerze.`
        )
      }

      // ── Kanał zwrotu ze snapshotu (fail-closed unknown; vendor_wallet single-vendor) ─
      const refundChannel = resolveRefundChannel(ent.policy_snapshot)

      // ── Saldo (4.1) + brutto emisji (detekcja „niewykorzystany") ───────────
      const remaining = Math.max(0, ent.remaining_amount ?? 0)
      // issued_gross: jawny override > voucher_redemption (po partial) > remaining.
      const issuedGrossFromRedemption = await tx.findIssuedGross(ent.id)
      const issuedGross =
        input.issued_gross_minor ?? issuedGrossFromRedemption ?? remaining

      const issuedAt = input.issued_at ?? ent.issued_at
      if (issuedAt == null) {
        throw new EntitlementNotRefundableError(
          `refund: entitlement ${ent.id} — brak issued_at (created_at/kolumna emisji); ` +
            `nie można policzyć okna odstąpienia 14 dni (fail-closed dla mechanizmu a)`
        )
      }
      const windowDays = resolveRefundWindowDays(ent.policy_snapshot)

      // ── Determinacja mechanizmu (rozłączne warunki, fail-closed) ───────────
      // Rzuca: RefundMechanismError (a po redeem / wygasłe prawo) / RefundWithdrawal
      // WindowError (a po oknie) / RefundAmountError (b bez salda) — PRZED efektami.
      const determination = determineRefundMechanism({
        requested: input.mechanism,
        state: ent.state,
        remaining_minor: remaining,
        issued_gross_minor: issuedGross,
        issued_at: issuedAt,
        now,
        window_days: windowDays,
      })

      // ── Copy rozróżniające (a)/(b) + anti-forfeiture (UX-DR-14) ────────────
      const copy = buildRefundCopy({
        mechanism: determination.mechanism,
        refunded_amount_minor: determination.refunded_amount_minor,
        currency,
      })

      // ── RODO art. 26 carry-forward (AC3) — KONSUMUJE istniejący kontrakt DSAR ─
      const dsarCarryForward = buildDsarCarryForward({
        market_id: resolvedMarketId,
        sales_channel_id: input.sales_channel_id ?? ent.sales_channel_id ?? null,
      })

      // ── Posting derecognition FAIL-CLOSED (ADR-139 §Granice) — NO posting + alarm ─
      const postingDeferral = buildRefundPostingDeferral({
        mechanism: determination.mechanism,
        unposted_amount_minor: determination.refunded_amount_minor,
        currency,
      })

      const scope: TransitionScope = {
        instance_id: requireRuntimeInstanceId("refund-entitlement"),
        market_id: resolvedMarketId,
        sales_channel_id: input.sales_channel_id ?? ent.sales_channel_id ?? null,
        vendor_id: input.vendor_id ?? ent.vendor_id ?? null,
        location_id: input.location_id ?? ent.location_id ?? null,
      }
      const actor: TransitionActor = input.actor ?? "customer"
      const actorHint = input.actor_hint ?? `customer:refund:${determination.mechanism}`
      const occurredAt = now.toISOString()

      const wiringDeps = {
        appendAudit: tx.appendAudit.bind(tx),
        appendOutbox: tx.appendOutbox.bind(tx),
        // v1.15.0 Story 5.9 (AC2): zapis stanu kodu na `client`-cie TEJ tx.
        invalidateVoucherCode: tx.invalidateVoucherCode.bind(tx),
        ...(this.deps.ledgerWriter
          ? { ledgerWriter: this.deps.ledgerWriter }
          : {}),
        ...(this.deps.postingActivation
          ? { postingActivation: this.deps.postingActivation }
          : {}),
        clock: () => now,
      }

      const events: TransitionEventEnvelope[] = []

      // ── Krok 1: <source> → REFUND_REQUESTED (niefinansowy, audit-only) ──────
      // Pomijany gdy już w REFUND_REQUESTED (refund zażądany wcześniej). Reużycie
      // JEDNEGO punktu okablowania (3.4) — refund to nowy CALLER (anti-dispersja R1).
      if (ent.state !== EntitlementInstanceState.REFUND_REQUESTED) {
        const step1 = await wireEntitlementTransitionPersisted(wiringDeps, {
          from: ent.state,
          to: EntitlementInstanceState.REFUND_REQUESTED,
          entitlement_id: ent.id,
          scope,
          actor,
          actor_hint: actorHint,
          occurred_at: occurredAt,
          transition_seq: `${input.refund_id}:request`,
        })
        await tx.updateEntitlementState(
          ent.id,
          ent.state,
          EntitlementInstanceState.REFUND_REQUESTED,
          now
        )
        events.push(step1.event)
      }

      // ── Krok 2: REFUND_REQUESTED → REFUNDED ────────────────────────────────
      // FAIL-CLOSED posting (ADR-139 §Granice): BRAK payloadu `posting` → hook
      // jest `attempted:false` (audit-only). Derecognition finansowy DEFEROWANY
      // (postingDeferral) — NIE wymyślamy księgowania REFUNDED w profilu, który go
      // nie zna. Event + audit tranzycji POWSTAJĄ (audytowalność niezależna).
      const step2 = await wireEntitlementTransitionPersisted(wiringDeps, {
        from: EntitlementInstanceState.REFUND_REQUESTED,
        to: EntitlementInstanceState.REFUNDED,
        entitlement_id: ent.id,
        scope,
        actor,
        actor_hint: actorHint,
        occurred_at: occurredAt,
        transition_seq: `${input.refund_id}:refunded`,
        // posting: CELOWO POMINIĘTY (fail-closed, ADR-139 §Granice).
      })
      await tx.updateEntitlementState(
        ent.id,
        EntitlementInstanceState.REFUND_REQUESTED,
        EntitlementInstanceState.REFUNDED,
        now
      )
      // L2: zeruj remaining_amount przy REFUNDED (defense-in-depth — spójność stan↔saldo)
      await tx.zeroRemainingAmount(ent.id)
      events.push(step2.event)

      // ── Rich audit refundu (ON CONFLICT id = refund idempotency_key) ───────
      const refundEnvelope: RefundLifecycleEnvelope = {
        schema_version: "1",
        event_type: ENTITLEMENT_REFUNDED_EVENT_TYPE,
        occurred_at: occurredAt,
        actor,
        idempotency_key: `entitlement:${ent.id}:refunded:${input.refund_id}`,
        scope,
        payload: {
          entitlement_id: ent.id,
          refund_id: input.refund_id,
          mechanism: determination.mechanism,
          refund_channel: refundChannel,
          refunded_amount_minor: determination.refunded_amount_minor,
          currency,
          fully_unused: determination.fully_unused,
          withdrawal_right_extinguished:
            determination.withdrawal_right_extinguished,
          copy,
          dsar_carry_forward: dsarCarryForward,
          posting_deferred: postingDeferral,
          payment_refund_idempotency_key: paymentRefundKey,
        },
      }
      await tx.appendOutbox(refundEnvelope)
      const ins = await tx.appendRefundEvent(refundEnvelope)
      if (!ins.inserted) {
        // Konflikt rich-audit po `refund_id` PRZED commitem (równoległy refund o tym
        // samym refund_id) — fail-closed rollback. Retry trafi w replay (REFUNDED).
        throw new EntitlementNotRefundableError(
          `refund: konflikt idempotencji (entitlement_id=${ent.id}, refund_id=` +
            `${input.refund_id}) — równoległy refund; rollback fail-closed`
        )
      }

      return {
        kind: "applied" as const,
        ent,
        determination,
        refundChannel,
        copy,
        dsarCarryForward,
        postingDeferral,
        posting: step2.posting,
        events,
        refundEnvelope,
      }
    })

    if (txOut.kind === "replay") {
      // Replay domeny: stan był już REFUNDED ⇒ ZERO ponownego zwrotu/tranzycji/eventu.
      const origEnv = txOut.originalEnvelope

      // M2: fail-closed gdy inny refund_id na REFUNDED (granularność idempotencji
      // domena↔płatność — różne refund_id generują różne payment keys, ryzyko
      // podwójnego zwrotu płatności po aktywacji Stripe / E6).
      if (origEnv && origEnv.payload.refund_id !== input.refund_id) {
        throw new EntitlementNotRefundableError(
          `refund: entitlement ${txOut.ent.id} już REFUNDED z refund_id=` +
            `${origEnv.payload.refund_id}; żądany refund_id=${input.refund_id} ` +
            `nie pasuje — fail-closed (granularność idempotencji domena↔płatność, M2)`
        )
      }

      // L1: zwracamy wartości ORYGINALNEGO refundu (utrwalone w rich-audycie),
      // NIE bieżącego inputu (który może mieć inny mechanism/kwotę, wprowadzając w błąd).
      const origMechanism = origEnv?.payload.mechanism ?? input.mechanism
      const origAmount =
        origEnv?.payload.refunded_amount_minor ??
        Math.max(0, txOut.ent.remaining_amount ?? 0)
      const origCopy =
        origEnv?.payload.copy ??
        buildRefundCopy({
          mechanism: origMechanism,
          refunded_amount_minor: origAmount,
          currency,
        })
      const origDsar =
        origEnv?.payload.dsar_carry_forward ??
        buildDsarCarryForward({
          market_id: requireEnvelopeMarketId(
            input.market_id ?? txOut.ent.market_id,
            "refund-entitlement"
          ),
          sales_channel_id:
            input.sales_channel_id ?? txOut.ent.sales_channel_id ?? null,
        })
      const origPostingDeferral =
        origEnv?.payload.posting_deferred ??
        buildRefundPostingDeferral({
          mechanism: origMechanism,
          unposted_amount_minor: origAmount,
          currency,
        })
      const origPaymentKey =
        origEnv?.payload.payment_refund_idempotency_key ?? paymentRefundKey
      const origFullyUnused = origEnv?.payload.fully_unused ?? false
      const origWithdrawalExtinguished =
        origEnv?.payload.withdrawal_right_extinguished ?? false

      return {
        entitlement_id: txOut.ent.id,
        refund_id: input.refund_id,
        mechanism: origMechanism,
        refund_channel: resolveRefundChannel(txOut.ent.policy_snapshot),
        refunded_amount_minor: origAmount,
        currency,
        fully_unused: origFullyUnused,
        withdrawal_right_extinguished: origWithdrawalExtinguished,
        new_state: EntitlementInstanceState.REFUNDED,
        copy: origCopy,
        dsar_carry_forward: origDsar,
        posting: {
          attempted: false,
          activated: false,
          persisted: false,
          deduped: true,
          reason:
            "domain replay — entitlement już REFUNDED; jeden refund (NIE podwaja zwrotu/tranzycji); posting derecognition deferowany (ADR-139 §Granice)",
        },
        posting_deferred: origPostingDeferral,
        payment_refund_idempotency_key: origPaymentKey,
        idempotent: true,
        emit_failed: false,
      }
    }

    // Applied: alarm deferralu (best-effort); event publication belongs to the outbox relay.
    if (this.deps.deferralSink) {
      try {
        await this.deps.deferralSink.alarm(txOut.postingDeferral, {
          entitlement_id: txOut.ent.id,
          refund_id: input.refund_id,
        })
      } catch {
        // Alarm best-effort — niepowodzenie NIE wycofuje refundu (deferral i tak w wyniku/audycie).
      }
    }

    const emitFailed = false // Publication belongs to the outbox relay.

    return {
      entitlement_id: txOut.ent.id,
      refund_id: input.refund_id,
      mechanism: txOut.determination.mechanism,
      refund_channel: txOut.refundChannel,
      refunded_amount_minor: txOut.determination.refunded_amount_minor,
      currency,
      fully_unused: txOut.determination.fully_unused,
      withdrawal_right_extinguished:
        txOut.determination.withdrawal_right_extinguished,
      new_state: EntitlementInstanceState.REFUNDED,
      copy: txOut.copy,
      dsar_carry_forward: txOut.dsarCarryForward,
      posting: txOut.posting,
      posting_deferred: txOut.postingDeferral,
      payment_refund_idempotency_key: paymentRefundKey,
      idempotent: false,
      emit_failed: emitFailed,
    }
  }
}

// ──────────────────────────────────────────────────────────────────────────
// Postgres store (production wiring)
// ──────────────────────────────────────────────────────────────────────────

type QueryResult<T> = Promise<{ rows: T[]; rowCount?: number | null }>
type PgClient = {
  query: <T = Record<string, unknown>>(
    text: string,
    values?: ReadonlyArray<unknown>
  ) => QueryResult<T>
  release: () => void
}
type PgPool = { connect: () => Promise<PgClient> }

function mapRefundableRow(row: Record<string, unknown>): RefundableEntitlement {
  const rawSnapshot = row.policy_snapshot
  if (
    rawSnapshot === null ||
    rawSnapshot === undefined ||
    typeof rawSnapshot !== "object" ||
    Array.isArray(rawSnapshot)
  ) {
    throw new Error(
      `entitlement_instance ${row.id as string}: policy_snapshot nie jest obiektem`
    )
  }
  const snap = rawSnapshot as Record<string, unknown>
  const issuedRaw = row.created_at
  return {
    id: row.id as string,
    entitlement_type: row.entitlement_type as EntitlementType,
    state: row.state as EntitlementInstanceState,
    remaining_amount:
      row.remaining_amount != null ? fromPgNumeric(row.remaining_amount) : null,
    policy_snapshot: snapshotPolicy(snap),
    vat_classification:
      (row.vat_classification ?? null) as VatClassification | null,
    issued_amount_currency:
      typeof snap.currency_code === "string" ? snap.currency_code : null,
    issued_at:
      issuedRaw == null
        ? null
        : issuedRaw instanceof Date
          ? issuedRaw
          : new Date(String(issuedRaw)),
    market_id: (row.market_id ?? null) as string | null,
    sales_channel_id: (row.sales_channel_id ?? null) as string | null,
    vendor_id: (row.vendor_id ?? null) as string | null,
    location_id: (row.location_id ?? null) as string | null,
  }
}

export class PostgresRefundEntitlementStore implements RefundEntitlementStore {
  constructor(private readonly pool: PgPool) {}

  async withTransaction<T>(
    fn: (tx: RefundEntitlementTx) => Promise<T>
  ): Promise<T> {
    const client = await this.pool.connect()
    try {
      await client.query("BEGIN")
      const result = await fn(new PostgresRefundEntitlementTx(client))
      await client.query("COMMIT")
      return result
    } catch (err) {
      await client.query("ROLLBACK")
      throw err
    } finally {
      client.release()
    }
  }
}

class PostgresRefundEntitlementTx implements RefundEntitlementTx {
  constructor(private readonly client: PgClient) {}

  async getEntitlementForUpdate(
    id: string
  ): Promise<RefundableEntitlement | null> {
    // v1.17.0 Story 4.1 (fix r2): `entitlement_instance` NIE MA kolumn
    // `vendor_id`/`location_id` (zmierzone information_schema na *_test) —
    // scope postingu bierze je z inputu wołającego, jak redeem-partial (5.7).
    const res = await this.client.query<Record<string, unknown>>(
      `SELECT id, entitlement_type, state, remaining_amount, policy_snapshot,
              vat_classification, created_at, market_id, sales_channel_id
         FROM entitlement_instance
        WHERE id = $1
        FOR UPDATE`,
      [id]
    )
    const row = res.rows[0]
    if (!row) return null
    return mapRefundableRow(row)
  }

  async findIssuedGross(entitlementId: string): Promise<number | null> {
    const res = await this.client.query<{ issued_gross_minor: string }>(
      `SELECT issued_gross_minor
         FROM voucher_redemption
        WHERE entitlement_id = $1
        LIMIT 1`,
      [entitlementId]
    )
    const row = res.rows[0]
    return row ? fromPgNumeric(row.issued_gross_minor) : null
  }

  async updateEntitlementState(
    id: string,
    fromState: EntitlementInstanceState,
    toState: EntitlementInstanceState,
    now: Date
  ): Promise<void> {
    const res = await this.client.query(
      `UPDATE entitlement_instance
          SET state = $3, updated_at = $4
        WHERE id = $1 AND state = $2`,
      [id, fromState, toState, now]
    )
    if ((res.rowCount ?? 0) !== 1) {
      throw new Error(
        `updateEntitlementState ${id}: ${fromState}→${toState} affected ` +
          `${res.rowCount ?? 0} rows (expected 1)`
      )
    }
  }

  async appendOutbox(event: TransitionEventEnvelope | RefundLifecycleEnvelope): Promise<unknown> {
    return appendStateEventOnClient(this.client, event)
  }

  async appendAudit(audit: TransitionAuditEnvelope): Promise<void> {
    await this.client.query(
      `INSERT INTO voucher_event (id, voucher_code, entitlement_id, event_type, payload, occurred_at, created_at)
       VALUES ($1, NULL, $2, $3, $4::jsonb, $5, NOW())`,
      [
        audit.idempotency_key,
        audit.entitlement_id,
        audit.event_type,
        JSON.stringify(audit),
        audit.occurred_at,
      ]
    )
  }

  async appendRefundEvent(
    envelope: RefundLifecycleEnvelope
  ): Promise<{ inserted: boolean }> {
    const res = await this.client.query(
      `INSERT INTO voucher_event (id, voucher_code, entitlement_id, event_type, payload, occurred_at, created_at)
       VALUES ($1, NULL, $2, $3, $4::jsonb, $5, NOW())
       ON CONFLICT (id) DO NOTHING`,
      [
        envelope.idempotency_key,
        envelope.payload.entitlement_id,
        envelope.event_type,
        JSON.stringify(envelope),
        envelope.occurred_at,
      ]
    )
    return { inserted: (res.rowCount ?? 0) === 1 }
  }

  async findRefundEnvelope(
    entitlementId: string
  ): Promise<RefundLifecycleEnvelope | null> {
    const res = await this.client.query<{ payload: unknown }>(
      `SELECT payload FROM voucher_event
       WHERE entitlement_id = $1
         AND event_type = $2
       LIMIT 1`,
      [entitlementId, ENTITLEMENT_REFUNDED_EVENT_TYPE]
    )
    const row = res.rows[0]
    return row ? (row.payload as RefundLifecycleEnvelope) : null
  }

  async zeroRemainingAmount(id: string): Promise<void> {
    await this.client.query(
      `UPDATE entitlement_instance SET remaining_amount = 0 WHERE id = $1`,
      [id]
    )
  }

  /**
   * v1.15.0 Story 5.9 (AC2): delegacja do JEDYNEGO producenta stanu kodu, na
   * `this.client` — czyli w tej samej transakcji, co zmiana stanu uprawnienia.
   * Ta jedna linia jest całą atomowością: nie ma tu `connect()` ani `BEGIN`.
   */
  async invalidateVoucherCode(input: {
    entitlement_id: string
    to_state: EntitlementInstanceState
    now: Date
  }): Promise<VoucherCodeInvalidationResult> {
    return invalidateVoucherCode(this.client, input)
  }
}

// ──────────────────────────────────────────────────────────────────────────
// In-memory store (testing) — mirror semantyki PG (ON CONFLICT DO NOTHING)
// ──────────────────────────────────────────────────────────────────────────

export class InMemoryRefundEntitlementStore implements RefundEntitlementStore {
  readonly outbox: Array<TransitionEventEnvelope | RefundLifecycleEnvelope> = []
  private rows: Map<string, RefundableEntitlement>
  private issuedGross: Map<string, number>
  private audits: TransitionAuditEnvelope[]
  private refundEvents: Map<string, RefundLifecycleEnvelope>
  private codes: Map<string, VoucherStatus>

  constructor(
    rows: RefundableEntitlement[] = [],
    issuedGross: Record<string, number> = {},
    /** v1.15.0 Story 5.9: stany kodów vouchera — `kod → status`. */
    codes: Record<string, VoucherStatus> = {}
  ) {
    this.rows = new Map(rows.map((r) => [r.id, { ...r }]))
    this.issuedGross = new Map(Object.entries(issuedGross))
    this.audits = []
    this.refundEvents = new Map()
    this.codes = new Map(Object.entries(codes))
    // v1.15.0 Story 5.9: kody z fixture'ów rejestrowane jako `idle`, chyba że
    // wołający poda inny stan. Bez tego każdy zastany test z voucherem
    // KWOTOWYM przewracałby się na `VoucherCodeBridgeMissingError` — a to jest
    // twierdzenie o BRAKU MOSTU, nie o zachowaniu, które test bada.
    for (const row of this.rows.values()) {
      const snap = row.policy_snapshot as Record<string, unknown>
      const code = typeof snap.voucher_code === "string" ? snap.voucher_code : null
      if (code && !this.codes.has(code)) {
        this.codes.set(code, "idle")
      }
    }
  }

  get(id: string): RefundableEntitlement | undefined {
    return this.rows.get(id)
  }

  /** Stan kodu po operacji — do asercji AC2 (oba wiersze, nie tylko jeden). */
  getVoucherStatus(code: string): VoucherStatus | undefined {
    return this.codes.get(code)
  }

  /** Append-only audyty utrwalone (po COMMIT) — do asercji AC1/AC2 w testach. */
  listAudits(): TransitionAuditEnvelope[] {
    return [...this.audits]
  }

  listRefundEvents(): RefundLifecycleEnvelope[] {
    return [...this.refundEvents.values()]
  }

  async withTransaction<T>(
    fn: (tx: RefundEntitlementTx) => Promise<T>
  ): Promise<T> {
    const rowsSnapshot = new Map(
      [...this.rows.entries()].map(([id, r]) => [id, { ...r }])
    )
    const auditsLen = this.audits.length
    const outboxLength = this.outbox.length
    const refundEventsSnapshot = new Map(this.refundEvents)
    // v1.15.0 Story 5.9: stany kodów WCHODZĄ do migawki rollbacku. Bez tego
    // in-memory „transakcja" cofałaby uprawnienie, a zostawiała stan kodu —
    // czyli modelowałaby dokładnie ten defekt, który ta story usuwa.
    const codesSnapshot = new Map(this.codes)
    try {
      return await fn(
        new InMemoryRefundEntitlementTx(
          this.rows,
          this.issuedGross,
          this.audits,
          this.refundEvents,
          this.codes,
          this.outbox
        )
      )
    } catch (err) {
      // Rollback: przywróć migawki + odetnij audyty tej tx (fail-closed, ZERO
      // efektów ubocznych na odrzuconej ścieżce).
      this.rows = rowsSnapshot
      this.audits.length = auditsLen
      this.outbox.length = outboxLength
      this.refundEvents = refundEventsSnapshot
      this.codes = codesSnapshot
      throw err
    }
  }
}

class InMemoryRefundEntitlementTx implements RefundEntitlementTx {
  async appendOutbox(event: TransitionEventEnvelope | RefundLifecycleEnvelope): Promise<unknown> {
    this.outbox.push(event)
    return { inserted: true }
  }

  constructor(
    private readonly rows: Map<string, RefundableEntitlement>,
    private readonly issuedGross: Map<string, number>,
    private readonly audits: TransitionAuditEnvelope[],
    private readonly refundEvents: Map<string, RefundLifecycleEnvelope>,
    private readonly codes: Map<string, VoucherStatus>,
    private readonly outbox: Array<TransitionEventEnvelope | RefundLifecycleEnvelope> = []
  ) {}

  async getEntitlementForUpdate(
    id: string
  ): Promise<RefundableEntitlement | null> {
    const row = this.rows.get(id)
    if (!row) return null
    const snap = row.policy_snapshot as Record<string, unknown>
    const derivedCurrency =
      typeof snap.currency_code === "string" ? snap.currency_code : null
    return {
      ...row,
      issued_amount_currency:
        row.issued_amount_currency !== undefined
          ? row.issued_amount_currency
          : derivedCurrency,
    }
  }

  async findIssuedGross(entitlementId: string): Promise<number | null> {
    return this.issuedGross.has(entitlementId)
      ? (this.issuedGross.get(entitlementId) as number)
      : null
  }

  async updateEntitlementState(
    id: string,
    fromState: EntitlementInstanceState,
    toState: EntitlementInstanceState,
    _now: Date
  ): Promise<void> {
    const row = this.rows.get(id)
    if (!row || row.state !== fromState) {
      throw new Error(
        `updateEntitlementState ${id}: expected ${fromState}, got ${row?.state ?? "not found"}`
      )
    }
    this.rows.set(id, { ...row, state: toState })
    void _now
  }

  async appendAudit(audit: TransitionAuditEnvelope): Promise<void> {
    this.audits.push(audit)
  }

  async appendRefundEvent(
    envelope: RefundLifecycleEnvelope
  ): Promise<{ inserted: boolean }> {
    if (this.refundEvents.has(envelope.idempotency_key)) {
      return { inserted: false }
    }
    this.refundEvents.set(envelope.idempotency_key, envelope)
    return { inserted: true }
  }

  async findRefundEnvelope(
    entitlementId: string
  ): Promise<RefundLifecycleEnvelope | null> {
    for (const envelope of this.refundEvents.values()) {
      if (envelope.payload.entitlement_id === entitlementId) {
        return envelope
      }
    }
    return null
  }

  async zeroRemainingAmount(id: string): Promise<void> {
    const row = this.rows.get(id)
    if (row) {
      this.rows.set(id, { ...row, remaining_amount: 0 })
    }
  }

  /**
   * v1.15.0 Story 5.9: mirror semantyki producenta. Rozstrzygnięcie bierze
   * z TEJ SAMEJ funkcji (`decideVoucherCodeInvalidation`), co ścieżka PG —
   * drugi zestaw reguł rozjechałby się cicho i zielony test przestałby mówić
   * cokolwiek o produkcji.
   */
  async invalidateVoucherCode(input: {
    entitlement_id: string
    to_state: EntitlementInstanceState
    now: Date
  }): Promise<VoucherCodeInvalidationResult> {
    const row = this.rows.get(input.entitlement_id)
    const snapshot = (row?.policy_snapshot ?? {}) as Record<string, unknown>
    const code =
      typeof snapshot.voucher_code === "string" ? snapshot.voucher_code : null
    const decision = decideVoucherCodeInvalidation({
      entitlement_id: input.entitlement_id,
      entitlement_type: row?.entitlement_type ?? null,
      voucher_code: code,
      current_status: code ? this.codes.get(code) ?? null : null,
      to_state: input.to_state,
    })
    if (decision.outcome === "invalidated" && decision.voucher_code) {
      this.codes.set(decision.voucher_code, decision.target_status)
    }
    return decision
  }
}

// ──────────────────────────────────────────────────────────────────────────
// Factory (production container wiring)
// ──────────────────────────────────────────────────────────────────────────

type EventBusLike = {
  emit?: (message: { name: string; data: unknown }) => Promise<unknown>
}

/** Event type alarmu deferralu refund postingu (ADR-139 §Granice). */
export const REFUND_POSTING_DEFERRED_EVENT_TYPE =
  "gp.entitlements.refund_posting_deferred.v1" as const

/**
 * Adapter zachowany dla konsolidacji mutatorów w Story 4.4; obecnie brak
 * produkcyjnego wywołującego. Webhook Stripe payment.refunded jest obsługiwany
 * przez stripe-payment-audit → revokeEntitlementsOnRefund w transakcji audytu
 * i outboxu. Nie podpinać tu drugiej obsługi tego samego webhooka.
 *
 * Buduje operację refund z kontenera. KRYTYCZNE: refund NIE przekazuje payloadu
 * postingu (fail-closed ADR-139 §Granice) ⇒ posting hook jest audit-only/no-op
 * NIEZALEŻNIE od bramki; derecognition finansowy DEFEROWANY (wymaga osobnego ADR).
 * Operacja NIE flipuje `runtime_enabled`, NIE księguje refundu, NIE deklaruje
 * finance sign-off (E6/P6).
 */
export function createRefundEntitlementOperationFromScope(scope: {
  resolve: (key: string) => unknown
}): RefundEntitlementOperation {
  const pool = resolveMoneyPathPgPool<PgPool>(scope, "createRefundEntitlementOperationFromScope")
  const eventBus: EventBusLike | undefined = resolveProducerEventBus(scope, "refund-entitlement")
  return new RefundEntitlementOperation({
    store: new PostgresRefundEntitlementStore(pool),
    events: {
      async emit(event) {
        await eventBus?.emit?.({ name: event.event_type, data: event })
      },
    },
    deferralSink: {
      async alarm(deferral, ctx) {
        // Alarm deferralu refund postingu (ADR-139 §Granice) → event bus (telemetria
        // LNE / monitoring). Best-effort; brak busu ⇒ deferral i tak w wyniku/audycie.
        await eventBus?.emit?.({
          name: REFUND_POSTING_DEFERRED_EVENT_TYPE,
          data: {
            event_type: REFUND_POSTING_DEFERRED_EVENT_TYPE,
            entitlement_id: ctx.entitlement_id,
            refund_id: ctx.refund_id,
            deferral,
          },
        })
      },
    },
  })
}
