/**
 * voucher-purchase-delivery.unit.spec.ts — Story 2.3 (AC2 / AC3 / AC4 / AC5).
 *
 * Testy bez kontenera Medusy, bez DB i BEZ SIECI: `createNotifications` jest
 * atrapą, a klient Brevo nigdy nie powstaje. Żaden test nie może wysłać maila.
 */

import {
  extractPurchaseDeliveryTrigger,
  findMarketContactPlaceholders,
  handleVoucherPurchaseDelivery,
  MARKET_LOCALES_UNAVAILABLE_ERROR_CODE,
  MARKET_RUNTIME_CONFIG_PLACEHOLDER_ERROR_CODE,
  STALE_QUEUED_THRESHOLD_MS,
  type PurchaseDeliveryDeps,
  type PurchaseDeliverySource,
} from "../../subscribers/voucher-purchase-delivery"
import {
  DispatchLedgerError,
  PgDispatchLedger,
  type DispatchLedgerSql,
} from "../../modules/voucher-delivery/dispatch-ledger"
import { hashRecipientEmail } from "../../modules/voucher-delivery/recipient-hash"
import {
  assertNonLoopbackAbsoluteUrl,
  buildVoucherPageUrl,
  isLanOnlyHost,
  marketStorefrontUrlEnvKey,
  resolveStorefrontBaseUrl,
  StorefrontBaseUrlNotConfiguredError,
  StorefrontBaseUrlNotReachableError,
} from "../../modules/voucher-delivery/voucher-page-url"
import {
  formatErrorCodeMarker,
  NOTIFICATION_TEMPLATE_KEYS,
} from "@gp/messaging"

const BUYER_EMAIL = "Kupujaca@Example.Test"
const ENTITLEMENT_ID = "entinst_2_3_001"
const VOUCHER_CODE = "BB-ABCD-1234"
const MARKET_ID = "bonbeauty"
const TEMPLATE_KEY = NOTIFICATION_TEMPLATE_KEYS.VOUCHER_PURCHASE_CONFIRMATION
const HANDOFF_TEMPLATE_KEY = NOTIFICATION_TEMPLATE_KEYS.VOUCHER_HANDOFF_LINK

/**
 * Story 5.7 — projekcja źródłowa niesie KOMPLET danych treści maila. Do 5.7
 * atrapa zwracała wyłącznie adres, kod i rynek, więc testy przechodziły dla
 * payloadu, który w produkcji wychodził z pustym imieniem, salonem i „Ważny do".
 */
const DEFAULT_SOURCE: PurchaseDeliverySource = {
  buyer_email: BUYER_EMAIL,
  voucher_code: VOUCHER_CODE,
  market_id: MARKET_ID,
  purchase_locale: "pl",
  customer_first_name: "Magda",
  seller_name: "Salon Bonbeauty",
  seller_handle: "salon-bonbeauty",
  order_id: "order_01KYSYPH78N80PE8YC85X6X3EK",
  order_display_id: "1042",
  purchase_date: "2026-07-30T09:15:00.000Z",
  voucher_expires_at: "2027-07-30T00:00:00.000Z",
  voucher_value_minor: 20000,
  voucher_currency: "PLN",
  salon_address_1: "ul. Handlowa 10",
  salon_address_2: null,
  salon_postal_code: "00-001",
  salon_city: "Warszawa",
}

/** Story 5.7 — wiersz `market_runtime_config` zasilony syncem gp-config. */
const DEFAULT_RUNTIME_CONFIG = {
  locales: { default: "pl", supported: ["pl", "en", "ua", "de"] },
  support_email: "kontakt@bonbeauty.pl",
  market_url: "https://dev.bonbeauty.pl",
}

// ── Atrapy ─────────────────────────────────────────────────────────────────

type Row = Record<string, unknown>

/** Ta sama atrapa co w teście ledgera: emuluje UNIQUE + guardy `WHERE status`. */
class FakeSql implements DispatchLedgerSql {
  readonly dispatch: Row[] = []
  readonly audit: Row[] = []

  async raw(sql: string, bindings: readonly unknown[] = []): Promise<unknown> {
    const q = sql.replace(/\s+/g, " ").trim()

    if (q.includes("INSERT INTO voucher_delivery_dispatch_audit")) {
      const [
        dispatch_id,
        entitlement_id,
        template_key,
        recipient_hash,
        env,
        instance_id,
        market_id,
        from_status,
        to_status,
        error_code,
        attempt_count,
        occurred_at,
        provider_status_code,
        provider_message,
      ] = bindings
      this.audit.push({
        provider_status_code,
        provider_message,
        dispatch_id,
        entitlement_id,
        template_key,
        recipient_hash,
        env,
        instance_id,
        market_id,
        from_status,
        to_status,
        error_code,
        attempt_count,
        occurred_at,
      })
      return { rows: [] }
    }

    if (q.includes("INSERT INTO voucher_delivery_dispatch")) {
      const [d, e, t, h, env, instanceId, m, f, l, now] = bindings as string[]
      if (this.find(e, t, h)) return { rows: [] }
      const row: Row = {
        dispatch_id: d,
        entitlement_id: e,
        template_key: t,
        recipient_hash: h,
        env,
        instance_id: instanceId,
        market_id: m,
        flow_id: f,
        locale: l,
        status: "queued",
        provider: null,
        provider_message_id: null,
        error_code: null,
        provider_status_code: null,
        provider_message: null,
        attempt_count: 1,
        queued_at: now,
      }
      this.dispatch.push(row)
      return { rows: [{ ...row }] }
    }

    if (q.startsWith("SELECT")) {
      const [e, t, h] = bindings as string[]
      const row = this.find(e, t, h)
      return { rows: row ? [{ ...row }] : [] }
    }

    if (q.includes("UPDATE voucher_delivery_dispatch")) {
      if (q.includes("SET status = 'sent'")) {
        // Bindingi w kolejności WYSTĄPIEŃ `?` (dialekt Knexa) — patrz R-2.3-H1.
        // `markSent` wiąże SZEŚĆ placeholderów (provider, provider_message_id,
        // correlation_token, sent_at, updated_at, dispatch_id). Pozycyjne
        // `[, , , , id]` trafiało w znacznik czasu, więc UPDATE NIGDY nie
        // znajdował wiersza i status zostawał `queued` — 8 asercji `sent` było
        // przez to CZERWONYCH na `main`.
        const [provider, messageId] = bindings as string[]
        const id = bindings[bindings.length - 1] as string
        const row = this.byId(id)
        if (!row || row.status !== "queued") return { rows: [] }
        Object.assign(row, {
          status: "sent",
          provider,
          provider_message_id: messageId,
          error_code: null,
          provider_status_code: null,
          provider_message: null,
          provider_error_kind: null,
        })
        return { rows: [{ ...row }] }
      }
      if (q.includes("SET status = 'failed'")) {
        // `markFailed` powtarza `$2` (`first_error_code`) i `$3` (`first_failed_at`),
        // a `toKnexPositionalSql` rozwija bindingi w kolejności WYSTĄPIEŃ `?`, więc
        // lista ma 7 pozycji, nie 5. Pozycyjne `[, , , , id]` trafiało w znacznik
        // czasu — UPDATE nigdy nie znajdował wiersza i status zostawał `queued`.
        // `dispatch_id` jest ostatnim placeholderem WHERE, więc bierzemy go z końca.
        const [provider, errorCode] = bindings as string[]
        // `dispatch_id` jest OSTATNIM wystapieniem `?` (guard WHERE), a
        // diagnostyka providera lezy tuz przed nim. Liczymy OD KONCA, bo kazda
        // nowa kolumna SET przesuwa liste — to juz trzeci fake w repo z tym
        // sprzezeniem (patrz voucher-delivery-dispatch-ledger.unit.spec.ts).
        const id = bindings[bindings.length - 1] as string
        // Story 4.6 dolozyla `non_recipient_failure_count` jako OSTATNIA
        // kolumne SET — i tak, to jest dokladnie to sprzezenie, ktore komentarz
        // wyzej zapowiadal. Nadal liczymy OD KONCA.
        const nonRecipientDelta = Number(bindings[bindings.length - 2] ?? 0)
        const providerErrorKind = bindings[bindings.length - 4] ?? null
        const providerMessage = bindings[bindings.length - 5] ?? null
        const providerStatusCode = bindings[bindings.length - 6] ?? null
        const row = this.byId(id)
        if (!row || row.status !== "queued") return { rows: [] }
        Object.assign(row, {
          status: "failed",
          provider: provider ?? row.provider,
          error_code: errorCode,
          provider_status_code: providerStatusCode,
          provider_message: providerMessage,
          non_recipient_failure_count:
            Number(row.non_recipient_failure_count ?? 0) + nonRecipientDelta,
          provider_error_kind: providerErrorKind,
          provider_attempted_at: provider ? new Date().toISOString() : null,
        })
        return { rows: [{ ...row }] }
      }
      const [now, , locale, market_id, flow_id, env, instance_id, id, ...allowed] =
        bindings as string[]
      const row = this.byId(id)
      if (!row || !allowed.includes(row.status as string)) return { rows: [] }
      void now
      Object.assign(row, {
        status: "queued",
        attempt_count: Number(row.attempt_count ?? 0) + 1,
        error_code: null,
        provider_status_code: null,
        provider_message: null,
        provider_error_kind: null,
        locale,
        market_id,
        flow_id,
        env,
        instance_id,
      })
      return { rows: [{ ...row }] }
    }

    throw new Error(`FakeSql: nieobsłużone zapytanie: ${q}`)
  }

  private find(e: string, t: string, h: string): Row | undefined {
    return this.dispatch.find(
      (r) =>
        r.entitlement_id === e &&
        r.template_key === t &&
        r.recipient_hash === h,
    )
  }

  private byId(id: string): Row | undefined {
    return this.dispatch.find((r) => r.dispatch_id === id)
  }
}

type LogEntry = {
  level: "info" | "warn" | "error"
  message: string
  meta?: unknown
}

function makeLogger() {
  const entries: LogEntry[] = []
  return {
    entries,
    info: (message: string, meta?: Record<string, unknown>) =>
      entries.push({ level: "info", message, meta }),
    warn: (message: string, meta?: Record<string, unknown>) =>
      entries.push({ level: "warn", message, meta }),
    error: (message: string, meta?: unknown) =>
      entries.push({ level: "error", message, meta }),
  }
}

function makeDeps(overrides: {
  source?: PurchaseDeliverySource | null
  sourceError?: Error
  dispatchImpl?: (payload: Record<string, unknown>) => Promise<unknown>
  locales?: { default: string; supported: string[] }
  /** R-2.3-M6: konfiguracja locale rynku NIEZNANA (błąd odczytu / brak bloku). */
  localesDegraded?: boolean
  sql?: FakeSql
  env?: NodeJS.ProcessEnv
  ledgerOverride?: PurchaseDeliveryDeps["ledger"]
  /** Story 5.7 — wiersz `market_runtime_config` rynku (`null` = brak wiersza). */
  runtimeConfig?: {
    locales: Record<string, unknown> | null
    support_email: string | null
    market_url: string | null
  } | null
  /** Story 5.7 — odczyt `market_runtime_config` nieudany (np. brak tabeli). */
  runtimeConfigDegraded?: boolean
}) {
  const sql = overrides.sql ?? new FakeSql()
  const logger = makeLogger()
  const dispatchCalls: Array<Record<string, unknown>> = []
  let seq = 0

  const deps: PurchaseDeliveryDeps = {
    sourceReader: {
      async findBuyerClaimSource() {
        if (overrides.sourceError) throw overrides.sourceError
        return overrides.source === undefined
          ? { ...DEFAULT_SOURCE }
          : overrides.source
      },
    },
    ledger:
      overrides.ledgerOverride ??
      new PgDispatchLedger(sql, {
        uuid: () => `dispatch-${++seq}`,
        now: () => new Date("2026-07-26T12:00:00.000Z"),
      }),
    dispatcher: {
      async dispatch(payload) {
        dispatchCalls.push(payload)
        if (overrides.dispatchImpl) return overrides.dispatchImpl(payload)
        return { id: "brevo-message-1" }
      },
    },
    marketLocales: {
      async read() {
        return {
          config: overrides.locales ?? {
            default: "pl",
            supported: ["pl", "en", "ua", "de"],
          },
          degraded: overrides.localesDegraded ?? false,
        }
      },
      async readRuntimeConfig() {
        return {
          row:
            overrides.runtimeConfig === undefined
              ? { ...DEFAULT_RUNTIME_CONFIG }
              : overrides.runtimeConfig,
          degraded: overrides.runtimeConfigDegraded ?? false,
        }
      },
    },
    logger,
    // Story 5.7 (AC6.2): baza deep-linku jest WYŁĄCZNIE per rynek — globalny
    // `STOREFRONT_URL` przestał być akceptowany.
    env: overrides.env ?? {
      GP_STOREFRONT_URL_BONBEAUTY: "https://dev.bonbeauty.pl",
      GP_ENV: "dev",
      GP_INSTANCE_ID: ENTITLEMENT_ID,
    },
  }

  return { deps, sql, logger, dispatchCalls }
}

function envelope(toState: string, fromState = "__genesis__") {
  return {
    schema_version: "1",
    event_type: "gp.entitlements.entitlement_state_changed.v1",
    occurred_at: "2026-07-26T12:00:00.000Z",
    actor: "system",
    scope: {
      instance_id: ENTITLEMENT_ID,
      market_id: MARKET_ID,
      vendor_id: null,
      location_id: null,
    },
    idempotency_key: `entitlement:${ENTITLEMENT_ID}:transition:${fromState}->${toState}`,
    payload: {
      entitlement_id: ENTITLEMENT_ID,
      from_state: fromState,
      to_state: toState,
      transitioned_at: "2026-07-26T12:00:00.000Z",
    },
  }
}

// ── Normalizacja wejścia ───────────────────────────────────────────────────

describe("extractPurchaseDeliveryTrigger", () => {
  it("czyta kopertę envelope.v1 (payload + scope.market_id)", () => {
    expect(extractPurchaseDeliveryTrigger(envelope("ISSUED"))).toEqual({
      entitlement_id: ENTITLEMENT_ID,
      to_state: "ISSUED",
      from_state: "__genesis__",
      instance_id: ENTITLEMENT_ID,
      // Story 11.2 (ADR-240): occurred_at koperty wyznacza okno kopert zastanych.
      occurred_at: "2026-07-26T12:00:00.000Z",
      market_id: MARKET_ID,
      // Story 4.4: ścieżka ZDARZENIOWA nie niesie celu — pełna matryca AD-7.
      dispatch_target: null,
    })
  })

  it("toleruje płaski payload (bez koperty)", () => {
    expect(
      extractPurchaseDeliveryTrigger({
        entitlement_id: ENTITLEMENT_ID,
        to_state: "ACTIVE",
        from_state: "ISSUED",
      }),
    ).toEqual({
      entitlement_id: ENTITLEMENT_ID,
      to_state: "ACTIVE",
      from_state: "ISSUED",
      instance_id: null,
      occurred_at: null,
      market_id: null,
      dispatch_target: null,
    })
  })

  it("nie wywraca się na śmieciowym wejściu", () => {
    expect(extractPurchaseDeliveryTrigger(null)).toEqual({
      entitlement_id: null,
      to_state: null,
      from_state: null,
      instance_id: null,
      occurred_at: null,
      market_id: null,
      dispatch_target: null,
    })
  })

  it("odmawia wysyłki bez jawnych env i instance_id zamiast zapisać unknown", async () => {
    const { deps, dispatchCalls, sql } = makeDeps({
      env: { GP_STOREFRONT_URL_BONBEAUTY: "https://dev.bonbeauty.pl" },
    })
    const withoutInstance = envelope("ISSUED")
    delete (withoutInstance.scope as { instance_id?: string }).instance_id

    const result = await handleVoucherPurchaseDelivery(withoutInstance, deps)

    expect(result).toMatchObject({
      outcome: "failed",
      error_code: "VOUCHER_DELIVERY_MEASUREMENT_CONTEXT_REQUIRED",
    })
    expect(dispatchCalls).toHaveLength(0)
    expect(sql.dispatch).toHaveLength(0)
  })

  it("zapisuje runtime instance_id, nawet gdy koperta niesie ID entitlementu", async () => {
    const { deps, dispatchCalls, sql } = makeDeps({
      env: {
        GP_STOREFRONT_URL_BONBEAUTY: "https://dev.bonbeauty.pl",
        GP_ENV: "dev",
        GP_INSTANCE_ID: "gp-dev",
      },
    })

    const result = await handleVoucherPurchaseDelivery(envelope("ISSUED"), deps)

    expect(result.outcome).toBe("sent")
    expect(dispatchCalls).toHaveLength(1)
    expect(sql.dispatch).toHaveLength(1)
    expect(sql.dispatch[0].instance_id).toBe("gp-dev")
  })

  it("Story 4.4 — czyta cel dosyłki z payloadu (oba człony klucza tożsamości)", () => {
    const trigger = extractPurchaseDeliveryTrigger({
      entitlement_id: ENTITLEMENT_ID,
      to_state: "ISSUED",
      dispatch_origin: "voucher_delivery_reconciliation_sweep",
      dispatch_target: {
        template_key: HANDOFF_TEMPLATE_KEY,
        recipient_hash: `sha256:${"a".repeat(64)}`,
      },
    })

    expect(trigger.dispatch_target).toEqual({
      template_key: HANDOFF_TEMPLATE_KEY,
      recipient_hash: `sha256:${"a".repeat(64)}`,
    })
  })

  it("Story 4.4 — cel bez `template_key` NIE degraduje się cicho do braku celu", () => {
    // Sentynela z pustym kluczem: handler odrzuci ją enumem. Zwrócenie tu
    // `null` znaczyłoby „wyślij całą matrycę" — czyli dokładnie tę wysyłkę
    // spoza celu, przed którą broni AC2.
    expect(
      extractPurchaseDeliveryTrigger({
        entitlement_id: ENTITLEMENT_ID,
        to_state: "ISSUED",
        dispatch_origin: "voucher_delivery_reconciliation_sweep",
        dispatch_target: { recipient_hash: null },
      }).dispatch_target,
    ).toEqual({ template_key: "", recipient_hash: null })
  })
})

// ── Story 4.4 / AC2: wejście dosyłki celowane w WIERSZ ─────────────────────

describe("Story 4.4 / AC2 — wysyłka spoza celu NIE NASTĘPUJE", () => {
  /**
   * Koperta z celem dosyłki (kształt, który buduje sweep). `dispatch_origin`
   * jest OBOWIĄZKOWY (review 4.4, finding #5): bez zaufanego znacznika
   * pochodzenia handler cel ignoruje.
   */
  function targetedEnvelope(
    templateKey: string,
    recipientHash: string | null = null,
    toState = "ISSUED",
  ) {
    const base = envelope(toState)
    return {
      ...base,
      payload: {
        ...base.payload,
        dispatch_origin: "voucher_delivery_reconciliation_sweep",
        dispatch_target: {
          template_key: templateKey,
          recipient_hash: recipientHash,
        },
      },
    }
  }

  it("cel „tylko handoff” ⇒ ZERO wywołań providera dla buyer-maila (dwa = RED)", async () => {
    const { deps, sql, dispatchCalls } = makeDeps({
      source: {
        ...DEFAULT_SOURCE,
        purchase_mode: "gift",
        gift_recipient_email: "obdarowana@example.test",
        gift_recipient_send_timing: "now",
        gift_recipient_bound_to_voucher_issue: true,
      },
    })

    const result = await handleVoucherPurchaseDelivery(
      targetedEnvelope(HANDOFF_TEMPLATE_KEY),
      deps,
    )

    // Sterownik zlicza wywołania providera — to jest bramka WYKONANIA.
    expect(
      dispatchCalls.filter((call) => call.template === TEMPLATE_KEY),
    ).toHaveLength(0)
    expect(
      dispatchCalls.filter((call) => call.template === HANDOFF_TEMPLATE_KEY),
    ).toHaveLength(1)

    // Zero wierszy ledgera poza celem: bramka stoi PRZED `reserveDispatch`.
    expect(sql.dispatch).toHaveLength(1)
    expect(sql.dispatch[0].template_key).toBe(HANDOFF_TEMPLATE_KEY)

    // Wynik CELU idzie na wierzch (inaczej sweep policzyłby to jako `skipped`).
    expect(result.outcome).toBe("sent")
    expect(result.handoff?.outcome).toBe("sent")
  })

  it("cel „tylko buyer” ⇒ handoff nie idzie, choć predykat prezentu przechodzi", async () => {
    const { deps, sql, dispatchCalls } = makeDeps({
      source: {
        ...DEFAULT_SOURCE,
        purchase_mode: "gift",
        gift_recipient_email: "obdarowana@example.test",
        gift_recipient_send_timing: "now",
        gift_recipient_bound_to_voucher_issue: true,
      },
    })

    const result = await handleVoucherPurchaseDelivery(
      targetedEnvelope(TEMPLATE_KEY),
      deps,
    )

    expect(
      dispatchCalls.filter((call) => call.template === HANDOFF_TEMPLATE_KEY),
    ).toHaveLength(0)
    expect(sql.dispatch).toHaveLength(1)
    expect(sql.dispatch[0].template_key).toBe(TEMPLATE_KEY)
    expect(result.outcome).toBe("sent")
    expect(result.handoff?.outcome).toBe("skipped_dispatch_target_mismatch")
  })

  it("cel z NIEPASUJĄCYM `recipient_hash` odmawia, choć szablon się zgadza", async () => {
    const { deps, sql, dispatchCalls } = makeDeps({})

    const result = await handleVoucherPurchaseDelivery(
      targetedEnvelope(TEMPLATE_KEY, `sha256:${"c".repeat(64)}`),
      deps,
    )

    expect(dispatchCalls).toHaveLength(0)
    expect(sql.dispatch).toHaveLength(0)
    expect(result.outcome).toBe("skipped_dispatch_target_mismatch")
  })

  it("cel SPOZA matrycy AD-7 ⇒ enum odmowy, zero wysyłek, zero wierszy ledgera", async () => {
    const { deps, sql, dispatchCalls } = makeDeps({})

    const result = await handleVoucherPurchaseDelivery(
      targetedEnvelope("appointment_reminder"),
      deps,
    )

    expect(result.outcome).toBe("skipped_dispatch_target_invalid")
    expect(dispatchCalls).toHaveLength(0)
    expect(sql.dispatch).toHaveLength(0)
  })

  it("cel bez `template_key` NIE degraduje się do wysyłki całej matrycy", async () => {
    const { deps, sql, dispatchCalls } = makeDeps({})

    const base = envelope("ISSUED")
    const result = await handleVoucherPurchaseDelivery(
      {
        ...base,
        payload: {
          ...base.payload,
          dispatch_origin: "voucher_delivery_reconciliation_sweep",
          dispatch_target: {},
        },
      },
      deps,
    )

    expect(result.outcome).toBe("skipped_dispatch_target_invalid")
    expect(dispatchCalls).toHaveLength(0)
    expect(sql.dispatch).toHaveLength(0)
  })

  it("BEZ celu zachowanie matrycy AD-7 jest nietknięte (ścieżka zdarzeniowa)", async () => {
    const { deps, sql, dispatchCalls } = makeDeps({
      source: {
        ...DEFAULT_SOURCE,
        purchase_mode: "gift",
        gift_recipient_email: "obdarowana@example.test",
        gift_recipient_send_timing: "now",
        gift_recipient_bound_to_voucher_issue: true,
      },
    })

    const result = await handleVoucherPurchaseDelivery(envelope("ISSUED"), deps)

    // Zgubiony event dotyczy WSZYSTKICH szablonów — komplet matrycy idzie dalej.
    expect(dispatchCalls).toHaveLength(2)
    expect(sql.dispatch).toHaveLength(2)
    expect(result.outcome).toBe("sent")
    expect(result.handoff?.outcome).toBe("sent")
  })
})

// ── Review 4.4, finding #5: pochodzenie celu ───────────────────────────────

describe("Review #5 — cel dosyłki bez zaufanego pochodzenia jest IGNOROWANY", () => {
  const GIFT_SOURCE = {
    ...DEFAULT_SOURCE,
    purchase_mode: "gift",
    gift_recipient_email: "obdarowana@example.test",
    gift_recipient_send_timing: "now",
    gift_recipient_bound_to_voucher_issue: true,
  }

  /** Cel wstrzyknięty do koperty z szyny zdarzeń — BEZ `dispatch_origin`. */
  function untrustedTargetEnvelope(templateKey: string) {
    const base = envelope("ISSUED")
    return {
      ...base,
      payload: {
        ...base.payload,
        dispatch_target: { template_key: templateKey, recipient_hash: null },
      },
    }
  }

  it("event z busa z `dispatch_target` ⇒ PEŁNA matryca AD-7, nie zawężenie", async () => {
    const { deps, sql, dispatchCalls } = makeDeps({
      source: { ...GIFT_SOURCE },
    })

    const result = await handleVoucherPurchaseDelivery(
      untrustedTargetEnvelope(TEMPLATE_KEY),
      deps,
    )

    // Gdyby cel został uhonorowany, poszedłby JEDEN mail zamiast dwóch —
    // Marta dostałaby jeden voucher, a wynik i tak byłby `sent`.
    expect(dispatchCalls).toHaveLength(2)
    expect(sql.dispatch).toHaveLength(2)
    expect(result.outcome).toBe("sent")
    expect(result.handoff?.outcome).toBe("sent")
  })

  it("zignorowanie NIE jest ciche — zostaje `warn` ze śladem szablonu", async () => {
    const { deps, logger } = makeDeps({ source: { ...GIFT_SOURCE } })

    await handleVoucherPurchaseDelivery(
      untrustedTargetEnvelope(HANDOFF_TEMPLATE_KEY),
      deps,
    )

    const warns = logger.entries.filter(
      (entry) =>
        entry.level === "warn" &&
        entry.message.includes("zignorowano `dispatch_target`"),
    )
    expect(warns).toHaveLength(1)
    // Ślad niesie klucz szablonu, NIGDY `recipient_hash` (nośnik tożsamości).
    expect(JSON.stringify(warns[0].meta)).not.toContain("recipient_hash")
  })

  it("kontrola dodatnia: TEN SAM cel ze znacznikiem sweepa JEST honorowany", async () => {
    const { deps, dispatchCalls } = makeDeps({ source: { ...GIFT_SOURCE } })

    const base = envelope("ISSUED")
    await handleVoucherPurchaseDelivery(
      {
        ...base,
        payload: {
          ...base.payload,
          dispatch_origin: "voucher_delivery_reconciliation_sweep",
          dispatch_target: { template_key: TEMPLATE_KEY, recipient_hash: null },
        },
      },
      deps,
    )

    // Bez tej kontroli bramka mogłaby po prostu wyłączyć celowanie w całości.
    expect(dispatchCalls).toHaveLength(1)
    expect(dispatchCalls[0].template).toBe(TEMPLATE_KEY)
  })

  it("nieznany `dispatch_origin` nie jest zaufany — allowlista, nie „cokolwiek”", async () => {
    const { deps, dispatchCalls } = makeDeps({ source: { ...GIFT_SOURCE } })

    const base = envelope("ISSUED")
    await handleVoucherPurchaseDelivery(
      {
        ...base,
        payload: {
          ...base.payload,
          dispatch_origin: "brevo_webhook_subscriber",
          dispatch_target: { template_key: TEMPLATE_KEY, recipient_hash: null },
        },
      },
      deps,
    )

    expect(dispatchCalls).toHaveLength(2)
  })
})

// ── Review 4.4, finding #1: wiersz ograniczający na ścieżce celowanej ───────

describe("Review #1 — awaria konfiguracji przy celu = handoff zużywa budżet", () => {
  const GIFT_SOURCE = {
    ...DEFAULT_SOURCE,
    purchase_mode: "gift",
    gift_recipient_email: "obdarowana@example.test",
    gift_recipient_send_timing: "now",
    gift_recipient_bound_to_voucher_issue: true,
  }

  function sweepTargeted(templateKey: string) {
    const base = envelope("ISSUED")
    return {
      ...base,
      payload: {
        ...base.payload,
        dispatch_origin: "voucher_delivery_reconciliation_sweep",
        dispatch_target: { template_key: templateKey, recipient_hash: null },
      },
    }
  }

  it("cel handoff + runtime config niekompletny ⇒ powstaje wiersz ograniczający HANDOFFU", async () => {
    const { deps, sql } = makeDeps({
      source: { ...GIFT_SOURCE },
      // Story 5.7 fail-loud: brak danych kontaktowych rynku. Handler wraca
      // ZANIM `runGiftHandoff` cokolwiek zarezerwuje.
      runtimeConfig: { locales: null, support_email: null, market_url: null },
    })

    const result = await handleVoucherPurchaseDelivery(
      sweepTargeted(HANDOFF_TEMPLATE_KEY),
      deps,
    )

    expect(result.outcome).toBe("failed")

    // TO jest defekt, który ta poprawka zamyka: bez wiersza sweep widzi „brak
    // wiersza", `attempt_count` nie rośnie i ponawia w KAŻDYM cyklu crona bez
    // końca, z zerowym zużyciem budżetu.
    expect(result.dispatch_id).not.toBeNull()
    expect(sql.dispatch).toHaveLength(1)
    expect(sql.dispatch[0].template_key).toBe(HANDOFF_TEMPLATE_KEY)
    expect(sql.dispatch[0].status).toBe("failed")
  })

  it("wiersz ograniczający NIE wychodzi poza cel — buyer-mail nie dostaje wiersza", async () => {
    const { deps, sql } = makeDeps({
      source: { ...GIFT_SOURCE },
      runtimeConfig: { locales: null, support_email: null, market_url: null },
    })

    await handleVoucherPurchaseDelivery(
      sweepTargeted(HANDOFF_TEMPLATE_KEY),
      deps,
    )

    // AC2 zostaje spełnione: zapis jest W celu, nie obok niego.
    expect(
      sql.dispatch.filter((row) => row.template_key === TEMPLATE_KEY),
    ).toHaveLength(0)
  })

  it("cel buyer + awaria konfiguracji ⇒ wiersz ograniczający buyera (zachowanie zastane)", async () => {
    const { deps, sql } = makeDeps({
      source: { ...GIFT_SOURCE },
      runtimeConfig: { locales: null, support_email: null, market_url: null },
    })

    const result = await handleVoucherPurchaseDelivery(
      sweepTargeted(TEMPLATE_KEY),
      deps,
    )

    expect(result.outcome).toBe("failed")
    expect(sql.dispatch).toHaveLength(1)
    expect(sql.dispatch[0].template_key).toBe(TEMPLATE_KEY)
  })

  it("BEZ celu awaria konfiguracji nadal zostawia wiersz buyera (ścieżka zdarzeniowa)", async () => {
    const { deps, sql } = makeDeps({
      source: { ...GIFT_SOURCE },
      runtimeConfig: { locales: null, support_email: null, market_url: null },
    })

    const result = await handleVoucherPurchaseDelivery(envelope("ISSUED"), deps)

    expect(result.outcome).toBe("failed")
    expect(sql.dispatch).toHaveLength(1)
    expect(sql.dispatch[0].template_key).toBe(TEMPLATE_KEY)
  })

  it("cel handoff BEZ adresu obdarowanej ⇒ brak wiersza, ale i brak udawania sukcesu", async () => {
    const { deps, sql } = makeDeps({
      source: { ...GIFT_SOURCE, gift_recipient_email: null },
      runtimeConfig: { locales: null, support_email: null, market_url: null },
    })

    const result = await handleVoucherPurchaseDelivery(
      sweepTargeted(HANDOFF_TEMPLATE_KEY),
      deps,
    )

    // Bez adresu nie ma tożsamości wiersza — taki entitlement jest
    // niedomykalny przez automat, a nie „ponawialny bez licznika".
    expect(result.outcome).toBe("failed")
    expect(sql.dispatch).toHaveLength(0)
  })
})

// ── Review 4.4, finding #7: para (entitlement, szablon) vs wiersz ───────────

describe("Review #7 — para wyznacza `recipient_hash` jednoznacznie", () => {
  it("hash wiersza jest FUNKCJĄ projekcji źródłowej, nie parametrem wywołania", async () => {
    // Granulacja wykluczenia w sweepie to para `(entitlement, szablon)`, a
    // tożsamość wiersza to trójka z `recipient_hash`. Ta różnica jest
    // NIESZKODLIWA dokładnie dopóki para wyznacza hash jednoznacznie. Gdyby
    // kiedyś powstała ścieżka nadająca drugi hash tej samej parze, zaparkowany
    // wiersz adresu A wykluczałby zdrowy wiersz adresu B — czyli literę AC1.
    const { deps: depsA, sql: sqlA } = makeDeps({
      source: { ...DEFAULT_SOURCE, buyer_email: "marta@example.test" },
    })
    await handleVoucherPurchaseDelivery(envelope("ISSUED"), depsA)

    const { deps: depsB, sql: sqlB } = makeDeps({
      source: { ...DEFAULT_SOURCE, buyer_email: "marta@example.test" },
    })
    await handleVoucherPurchaseDelivery(envelope("ISSUED"), depsB)

    // Ten sam entitlement + ten sam szablon + ta sama projekcja ⇒ ten sam hash.
    expect(sqlA.dispatch[0].recipient_hash).toBe(
      sqlB.dispatch[0].recipient_hash,
    )
    expect(sqlA.dispatch[0].entitlement_id).toBe(
      sqlB.dispatch[0].entitlement_id,
    )
    expect(sqlA.dispatch[0].template_key).toBe(sqlB.dispatch[0].template_key)
  })

  it("kontrola kontroli: inny adres w projekcji DAJE inny hash (test nie jest tautologią)", async () => {
    const { deps: depsA, sql: sqlA } = makeDeps({
      source: { ...DEFAULT_SOURCE, buyer_email: "marta@example.test" },
    })
    await handleVoucherPurchaseDelivery(envelope("ISSUED"), depsA)

    const { deps: depsB, sql: sqlB } = makeDeps({
      source: { ...DEFAULT_SOURCE, buyer_email: "inna@example.test" },
    })
    await handleVoucherPurchaseDelivery(envelope("ISSUED"), depsB)

    expect(sqlA.dispatch[0].recipient_hash).not.toBe(
      sqlB.dispatch[0].recipient_hash,
    )
  })
})

// ── AC2: matryca AD-7 ──────────────────────────────────────────────────────

describe("AC2 — matryca normatywna AD-7 (stan → szablon)", () => {
  it("ISSUED → dokładnie jeden dispatch `voucher_purchase_confirmation` do buyera", async () => {
    const { deps, sql, dispatchCalls } = makeDeps({})

    const result = await handleVoucherPurchaseDelivery(envelope("ISSUED"), deps)

    expect(result.outcome).toBe("sent")
    expect(dispatchCalls).toHaveLength(1)
    expect(dispatchCalls[0].template).toBe(TEMPLATE_KEY)
    expect(
      (dispatchCalls[0].data as Record<string, unknown>).template_key,
    ).toBe(TEMPLATE_KEY)
    expect(dispatchCalls[0].to).toBe(BUYER_EMAIL)
    expect(sql.dispatch).toHaveLength(1)
    expect(sql.dispatch[0].status).toBe("sent")
  })

  it("ACTIVE bez wcześniejszego ISSUED → dogonienie (JEDEN mail, ten sam template_key)", async () => {
    const { deps, sql, dispatchCalls } = makeDeps({})

    const result = await handleVoucherPurchaseDelivery(
      envelope("ACTIVE", "ISSUED"),
      deps,
    )

    expect(result.outcome).toBe("sent")
    expect(dispatchCalls).toHaveLength(1)
    // ACTIVE nie wprowadza NOWEGO szablonu — dogania ten sam klucz.
    expect(dispatchCalls[0].template).toBe(TEMPLATE_KEY)
    expect(sql.dispatch.map((r) => r.template_key)).toEqual([TEMPLATE_KEY])
  })

  it.each([
    "REDEEMED_FULL",
    "EXPIRED",
    "VOIDED",
    "REFUNDED",
    "PENDING_VENDOR_DECISION",
  ])(
    "stan %s spoza matrycy → no-op BEZ błędu i bez wiersza w ledgerze",
    async (state) => {
      const { deps, sql, dispatchCalls, logger } = makeDeps({})

      const result = await handleVoucherPurchaseDelivery(
        envelope(state, "ACTIVE"),
        deps,
      )

      expect(result.outcome).toBe("skipped_state_out_of_matrix")
      expect(dispatchCalls).toHaveLength(0)
      expect(sql.dispatch).toHaveLength(0)
      expect(logger.entries.filter((e) => e.level === "error")).toEqual([])
    },
  )

  it("NIE implementuje gift/handoff (`voucher_handoff_link` = Story 2.4)", async () => {
    const { deps, dispatchCalls } = makeDeps({})
    await handleVoucherPurchaseDelivery(envelope("ISSUED"), deps)

    expect(JSON.stringify(dispatchCalls)).not.toContain("voucher_handoff_link")
  })

  it("payload niesie market_id + flow_id + locale (bez nich provider nie rozwiąże nadawcy)", async () => {
    const { deps, dispatchCalls } = makeDeps({})
    await handleVoucherPurchaseDelivery(envelope("ISSUED"), deps)

    expect(dispatchCalls[0].data).toMatchObject({
      market_id: MARKET_ID,
      flow_id: "voucher_purchase_delivery",
      locale: "pl",
    })
  })
})

// ── AC5: idempotencja end-to-end (NFR3) ────────────────────────────────────

describe("AC5 — idempotencja end-to-end (NFR3)", () => {
  it("N konsumpcji (ISSUED ×2 + ACTIVE ×2) → `createNotifications` wywołane DOKŁADNIE RAZ", async () => {
    const { deps, sql, dispatchCalls } = makeDeps({})

    await handleVoucherPurchaseDelivery(envelope("ISSUED"), deps)
    await handleVoucherPurchaseDelivery(envelope("ISSUED"), deps)
    await handleVoucherPurchaseDelivery(envelope("ACTIVE", "ISSUED"), deps)
    await handleVoucherPurchaseDelivery(envelope("ACTIVE", "ISSUED"), deps)

    expect(dispatchCalls).toHaveLength(1)
    expect(sql.dispatch).toHaveLength(1)
    expect(sql.dispatch[0].status).toBe("sent")
  })

  it("ACTIVE po ISSUED nie tworzy drugiego wiersza ani drugiego maila", async () => {
    const { deps, sql, dispatchCalls } = makeDeps({})

    const first = await handleVoucherPurchaseDelivery(envelope("ISSUED"), deps)
    const second = await handleVoucherPurchaseDelivery(
      envelope("ACTIVE", "ISSUED"),
      deps,
    )

    expect(first.outcome).toBe("sent")
    expect(second.outcome).toBe("skipped_already_sent")
    expect(dispatchCalls).toHaveLength(1)
    expect(sql.dispatch).toHaveLength(1)
  })

  it("redelivery webhooka: 5 konsumpcji tej samej tranzycji → jeden mail", async () => {
    const { deps, dispatchCalls } = makeDeps({})

    for (let i = 0; i < 5; i += 1) {
      await handleVoucherPurchaseDelivery(envelope("ISSUED"), deps)
    }

    expect(dispatchCalls).toHaveLength(1)
  })

  it("`sent` blokuje ponowną wysyłkę BEZWARUNKOWO", async () => {
    const { deps, sql, dispatchCalls } = makeDeps({})

    await handleVoucherPurchaseDelivery(envelope("ISSUED"), deps)
    expect(sql.dispatch[0].status).toBe("sent")

    const again = await handleVoucherPurchaseDelivery(envelope("ISSUED"), deps)
    expect(again.outcome).toBe("skipped_already_sent")
    expect(dispatchCalls).toHaveLength(1)
  })

  it("`failed` NIE blokuje legalnego retry — druga konsumpcja wysyła ponownie", async () => {
    const sql = new FakeSql()
    let attempt = 0
    const { deps, dispatchCalls } = makeDeps({
      sql,
      dispatchImpl: async () => {
        attempt += 1
        if (attempt === 1) {
          const error = new Error("provider odrzucił") as Error & {
            code: string
          }
          error.code = "BREVO_TEMPLATE_NOT_CONFIGURED"
          throw error
        }
        return { id: "brevo-retry-1" }
      },
    })

    const first = await handleVoucherPurchaseDelivery(envelope("ISSUED"), deps)
    expect(first.outcome).toBe("failed")
    expect(first.error_code).toBe("BREVO_TEMPLATE_NOT_CONFIGURED")
    expect(sql.dispatch[0].status).toBe("failed")

    const retry = await handleVoucherPurchaseDelivery(
      envelope("ACTIVE", "ISSUED"),
      deps,
    )
    expect(retry.outcome).toBe("sent")
    expect(dispatchCalls).toHaveLength(2)
    // Nadal JEDEN wiersz — retry przejmuje rezerwację.
    expect(sql.dispatch).toHaveLength(1)
    expect(sql.dispatch[0].status).toBe("sent")
  })

  it("test-the-test: upsert nadpisujący stan (zamiast ON CONFLICT DO NOTHING) ŁAMIE ten test", async () => {
    // Atrapa ledgera zachowująca się jak `ON CONFLICT DO UPDATE` resetujący
    // status do `queued` — czyli dokładnie regresja, przed którą broni AC5.
    const rows = new Map<string, { dispatch_id: string; status: string }>()
    let seq = 0
    const brokenLedger: PurchaseDeliveryDeps["ledger"] = {
      async reserveDispatch(input) {
        const key = `${input.entitlement_id}|${input.template_key}|${input.recipient_hash}`
        const existing = rows.get(key)
        if (existing) {
          existing.status = "queued" // ← upsert nadpisujący stan
          return {
            outcome: "reserved",
            dispatch_id: existing.dispatch_id,
            status: "queued",
            attempt_count: 1,
            queued_at: null,
          }
        }
        const row = { dispatch_id: `broken-${++seq}`, status: "queued" }
        rows.set(key, row)
        return {
          outcome: "reserved",
          dispatch_id: row.dispatch_id,
          status: "queued",
          attempt_count: 1,
          queued_at: null,
        }
      },
      async markSent() {
        return true
      },
      async markFailed() {
        return true
      },
      async findByIdentity() {
        return null
      },
    }

    const { deps, dispatchCalls } = makeDeps({ ledgerOverride: brokenLedger })

    await handleVoucherPurchaseDelivery(envelope("ISSUED"), deps)
    await handleVoucherPurchaseDelivery(envelope("ACTIVE", "ISSUED"), deps)

    // Regresja jest WIDOCZNA: dwa maile zamiast jednego.
    expect(dispatchCalls.length).toBeGreaterThan(1)
  })

  it("idempotency_key Medusy jest wyprowadzony z klucza ledgera (dwie warstwy, jedna tożsamość)", async () => {
    const { deps, dispatchCalls, sql } = makeDeps({})
    await handleVoucherPurchaseDelivery(envelope("ISSUED"), deps)

    const hash = hashRecipientEmail(BUYER_EMAIL)
    expect(dispatchCalls[0].idempotency_key).toBe(
      `voucher-purchase-delivery:${ENTITLEMENT_ID}:${TEMPLATE_KEY}:${hash}`,
    )
    expect(dispatchCalls[0].id).toBe(sql.dispatch[0].dispatch_id)
  })

  it("retry przekazuje stabilne ID notyfikacji tego samego dispatchu", async () => {
    const sql = new FakeSql()
    const { deps, dispatchCalls } = makeDeps({
      sql,
      dispatchImpl: async () => {
        throw new Error(
          "provider failed [gp_error_code=BREVO_TEMPLATE_NOT_CONFIGURED]",
        )
      },
    })

    await handleVoucherPurchaseDelivery(envelope("ISSUED"), deps)
    await handleVoucherPurchaseDelivery(envelope("ACTIVE", "ISSUED"), deps)

    expect(dispatchCalls).toHaveLength(2)
    expect(dispatchCalls[0].id).toBe(sql.dispatch[0].dispatch_id)
    expect(dispatchCalls[1].id).toBe(sql.dispatch[0].dispatch_id)
    expect(dispatchCalls[1].idempotency_key).toBe(
      dispatchCalls[0].idempotency_key,
    )
  })
})

// ── AC3: locale zakupu ─────────────────────────────────────────────────────

describe("AC3 — purchase_locale: odczyt, walidacja, jawny fallback", () => {
  it("purchase_locale obecne i wspierane → mail w tym locale", async () => {
    const { deps, dispatchCalls } = makeDeps({
      source: {
        ...DEFAULT_SOURCE,
        market_id: MARKET_ID,
        purchase_locale: "ua",
      },
    })

    await handleVoucherPurchaseDelivery(envelope("ISSUED"), deps)

    expect((dispatchCalls[0].data as Record<string, unknown>).locale).toBe("ua")
  })

  it("brak purchase_locale → fallback `locales.default` Z LOGIEM (nigdy cichy)", async () => {
    const { deps, dispatchCalls, logger } = makeDeps({
      source: {
        ...DEFAULT_SOURCE,
        market_id: MARKET_ID,
        purchase_locale: null,
      },
      locales: { default: "pl", supported: ["pl", "en"] },
    })

    await handleVoucherPurchaseDelivery(envelope("ISSUED"), deps)

    expect((dispatchCalls[0].data as Record<string, unknown>).locale).toBe("pl")
    const warn = logger.entries.find(
      (e) =>
        e.level === "warn" &&
        e.message.includes("[market-locale]") &&
        (e.meta as Record<string, unknown> | undefined)?.reason === "missing",
    )
    expect(warn).toBeDefined()
    expect((warn?.meta as Record<string, unknown>).market_id).toBe(MARKET_ID)
  })

  it("locale spoza listy rynku → fallback + `warn` (nie wysyłka w nieistniejącym locale)", async () => {
    const { deps, dispatchCalls, logger } = makeDeps({
      source: {
        ...DEFAULT_SOURCE,
        market_id: MARKET_ID,
        purchase_locale: "fr",
      },
      locales: { default: "pl", supported: ["pl", "en"] },
    })

    await handleVoucherPurchaseDelivery(envelope("ISSUED"), deps)

    expect((dispatchCalls[0].data as Record<string, unknown>).locale).toBe("pl")
    expect(
      logger.entries.some(
        (e) =>
          e.level === "warn" &&
          (e.meta as Record<string, unknown> | undefined)?.reason ===
            "not_supported_by_market",
      ),
    ).toBe(true)
  })

  it("`buyer_locale` ze snapshotu polityki jest wtórnym nośnikiem tej samej intencji", async () => {
    const { deps, dispatchCalls } = makeDeps({
      source: {
        ...DEFAULT_SOURCE,
        market_id: MARKET_ID,
        purchase_locale: null,
        buyer_locale: "en",
      },
    })

    await handleVoucherPurchaseDelivery(envelope("ISSUED"), deps)
    expect((dispatchCalls[0].data as Record<string, unknown>).locale).toBe("en")
  })
})

// ── AC4: treść maila (kod + link claim) ────────────────────────────────────

describe("AC4 — kod vouchera + link claim z prefiksem locale", () => {
  it("payload zawiera kod vouchera i link claim z prefiksem locale ZAKUPU", async () => {
    const { deps, dispatchCalls } = makeDeps({
      source: {
        ...DEFAULT_SOURCE,
        market_id: MARKET_ID,
        purchase_locale: "ua",
      },
    })

    await handleVoucherPurchaseDelivery(envelope("ISSUED"), deps)

    const data = dispatchCalls[0].data as Record<string, unknown>
    expect(data.voucher_code).toBe(VOUCHER_CODE)
    // Story 5.7: nazwą linku w payloadzie potwierdzenia jest `voucher_pdf_url`
    // (klucz manifestu), a jego wartością strona vouchera — nie PDF.
    expect(data.voucher_pdf_url).toBe(
      `https://dev.bonbeauty.pl/ua/voucher/${VOUCHER_CODE}`,
    )
    expect(String(data.voucher_pdf_url)).not.toMatch(/\.pdf$/i)
    // Twarde `pl` w linku to dokładnie regresja, której zakazuje AC4.
    expect(String(data.voucher_pdf_url)).not.toContain("/pl/")
    // `claim_url` był nazwą, której nie czytał ŻADEN szablon (defekt 5.3).
    expect(data.claim_url).toBeUndefined()
  })

  it("brak base URL storefrontu → FAIL-LOUD z kodem błędu, nigdy link do localhost", async () => {
    const { deps, sql, dispatchCalls, logger } = makeDeps({
      env: { GP_ENV: "dev", GP_INSTANCE_ID: ENTITLEMENT_ID },
    })

    const result = await handleVoucherPurchaseDelivery(envelope("ISSUED"), deps)

    expect(result.outcome).toBe("failed")
    expect(result.error_code).toBe(
      "VOUCHER_DELIVERY_STOREFRONT_URL_NOT_CONFIGURED",
    )
    expect(dispatchCalls).toHaveLength(0)
    // Brak konfiguracji nie zostawia po sobie sierotnego wiersza `queued` —
    // ale ZOSTAWIA wiersz OGRANICZAJĄCY `failed` z kodem konfiguracji (fix-round
    // 5.7): bez niego sweep 2.5 widzi „brak wiersza" i ponawia bez licznika.
    expect(sql.dispatch).toHaveLength(1)
    expect(sql.dispatch[0].status).toBe("failed")
    expect(sql.dispatch[0].error_code).toBe(
      "VOUCHER_DELIVERY_STOREFRONT_URL_NOT_CONFIGURED",
    )
    expect(JSON.stringify(logger.entries)).not.toContain("localhost")
  })

  it("Story 5.7 AC6.2: liczy się WYŁĄCZNIE env per rynek — globalny nie jest fallbackiem", () => {
    expect(marketStorefrontUrlEnvKey("bonbeauty")).toBe(
      "GP_STOREFRONT_URL_BONBEAUTY",
    )
    expect(
      resolveStorefrontBaseUrl({
        marketId: "bonbeauty",
        env: { GP_STOREFRONT_URL_BONBEAUTY: "https://bonbeauty.pl/" },
      }),
    ).toBe("https://bonbeauty.pl")

    // Globalny `STOREFRONT_URL` cicho kierował maile jednego rynku na
    // storefront innego — po 5.7 nie jest już źródłem.
    expect(() =>
      resolveStorefrontBaseUrl({
        marketId: "bongarden",
        env: { STOREFRONT_URL: "https://bonbeauty.pl" },
      }),
    ).toThrow(StorefrontBaseUrlNotConfiguredError)
  })

  it("brak jakiejkolwiek konfiguracji base URL rzuca, a nie zwraca localhost", () => {
    expect(() =>
      resolveStorefrontBaseUrl({ marketId: "bonbeauty", env: {} }),
    ).toThrow(StorefrontBaseUrlNotConfiguredError)
  })

  it("Story 5.7 AC6.3: loopback, URL względny i zły protokół są odrzucane", () => {
    for (const value of [
      "http://localhost:8000",
      "http://127.0.0.1:8000",
      "http://[::1]:8000",
      "http://0.0.0.0:8000",
      "dev.bonbeauty.pl",
      "/pl/voucher",
      "ftp://dev.bonbeauty.pl",
    ]) {
      expect(() =>
        resolveStorefrontBaseUrl({
          marketId: "bonbeauty",
          env: { GP_STOREFRONT_URL_BONBEAUTY: value },
        }),
      ).toThrow(StorefrontBaseUrlNotReachableError)
    }
  })

  // ── Finding #1 review 5.7: nazwa guarda mówi o KSZTAŁCIE, nie o osiągalności

  it("adres LAN PRZECHODZI walidację kształtu — bo to jedyny sposób testu na urządzeniu", () => {
    // Odrzucenie zakresów prywatnych zabrałoby PO jedyną ścieżkę testu na
    // telefonie. Guard ma nie kłamać ani w jedną, ani w drugą stronę.
    expect(
      assertNonLoopbackAbsoluteUrl("bonbeauty", "http://192.168.100.91:3002"),
    ).toBe("http://192.168.100.91:3002")
  })

  it("adres LAN zostawia `warn` — sygnał, którego brakowało przy martwym linku PO", () => {
    const warnings: Array<{ message: string; meta?: Record<string, unknown> }> =
      []
    const logger = {
      warn: (message: string, meta?: Record<string, unknown>) =>
        warnings.push({ message, meta }),
    }

    for (const host of [
      "192.168.100.91",
      "10.0.0.5",
      "172.16.3.9",
      "169.254.1.1",
      "macbook.local",
    ]) {
      expect(isLanOnlyHost(host)).toBe(true)
    }
    // Publiczny host NIE ostrzega — inaczej warn zszedłby do szumu.
    expect(isLanOnlyHost("dev.bonbeauty.pl")).toBe(false)
    expect(isLanOnlyHost("172.32.0.1")).toBe(false)

    resolveStorefrontBaseUrl({
      marketId: "bonbeauty",
      env: { GP_STOREFRONT_URL_BONBEAUTY: "http://192.168.100.91:3002" },
      logger,
    })
    expect(warnings).toHaveLength(1)
    expect(warnings[0].message).toContain("SIECI LOKALNEJ")
    expect(warnings[0].meta?.base_url_host).toBe("192.168.100.91")

    warnings.length = 0
    resolveStorefrontBaseUrl({
      marketId: "bonbeauty",
      env: { GP_STOREFRONT_URL_BONBEAUTY: "https://dev.bonbeauty.pl" },
      logger,
    })
    expect(warnings).toHaveLength(0)
  })

  it("guard NIE robi I/O — nazwa nie może znów obiecywać osiągalności", () => {
    // Test-the-name: gdyby ktoś dołożył probe, ta funkcja przestałaby być
    // synchroniczna. Kontrakt „kształt, zero sieci" jest tu asercją.
    expect(assertNonLoopbackAbsoluteUrl("bonbeauty", "https://x.test/a/")).toBe(
      "https://x.test/a",
    )
    expect(
      (
        assertNonLoopbackAbsoluteUrl as unknown as {
          constructor: { name: string }
        }
      ).constructor.name,
    ).toBe("Function")
  })

  it("kod vouchera w linku jest URL-encoded", () => {
    expect(
      buildVoucherPageUrl({
        baseUrl: "https://x.test/",
        locale: "pl",
        voucherCode: "A B/C",
      }),
    ).toBe("https://x.test/pl/voucher/A%20B%2FC")
  })

  it("Story 5.7 AC3/AC4: payload niesie komplet zmiennych treści z projekcji", async () => {
    const { deps, dispatchCalls } = makeDeps({})

    await handleVoucherPurchaseDelivery(envelope("ISSUED"), deps)

    const data = dispatchCalls[0].data as Record<string, unknown>
    expect(data.customer_first_name).toBe("Magda")
    expect(data.salon_name).toBe("Salon Bonbeauty")
    expect(data.salon_address).toBe("ul. Handlowa 10, 00-001 Warszawa")
    expect(data.salon_url).toBe(
      "https://dev.bonbeauty.pl/pl/sellers/salon-bonbeauty",
    )
    expect(data.order_id).toBe("1042")
    expect(data.purchase_date).toBe("30.07.2026")
    expect(data.voucher_expires_at).toBe("30.07.2027")
    expect(data.voucher_value).toBe("200,00")
    expect(data.voucher_currency).toBe("PLN")
    // Kontakt i URL rynku pochodzą z TABELI, nie z env.
    expect(data.support_email).toBe("kontakt@bonbeauty.pl")
    expect(data.market_url).toBe("https://dev.bonbeauty.pl")
  })

  it("Story 5.7 AC4.8: brak danych treści → `failed` z kodem, NIGDY `sent`", async () => {
    const { deps, sql, dispatchCalls } = makeDeps({
      source: { ...DEFAULT_SOURCE, customer_first_name: null },
    })

    const result = await handleVoucherPurchaseDelivery(envelope("ISSUED"), deps)

    expect(result.outcome).toBe("failed")
    expect(result.error_code).toBe("VOUCHER_DELIVERY_PAYLOAD_INCOMPLETE")
    expect(dispatchCalls).toHaveLength(0)
    // Rezerwacja istnieje, ale single-writer domknął ją jako `failed`.
    expect(sql.dispatch).toHaveLength(1)
    expect(sql.dispatch[0].status).toBe("failed")
  })

  it("Story 5.7 AC2: brak wiersza market_runtime_config → `failed` przed wysyłką, z wierszem OGRANICZAJĄCYM", async () => {
    const { deps, sql, dispatchCalls, logger } = makeDeps({
      runtimeConfig: null,
    })

    const result = await handleVoucherPurchaseDelivery(envelope("ISSUED"), deps)

    expect(result.outcome).toBe("failed")
    expect(result.error_code).toBe(
      "VOUCHER_DELIVERY_MARKET_RUNTIME_CONFIG_INCOMPLETE",
    )
    expect(dispatchCalls).toHaveLength(0)
    // Fix-round 5.7: wiersz POWSTAJE i kończy jako `failed` z kodem konfiguracji.
    // Żadnego `queued` w spoczynku — przez `queued` przechodzimy tranzytem.
    expect(sql.dispatch).toHaveLength(1)
    expect(sql.dispatch[0].status).toBe("failed")
    expect(sql.dispatch[0].error_code).toBe(
      "VOUCHER_DELIVERY_MARKET_RUNTIME_CONFIG_INCOMPLETE",
    )
    // …i jest to wiersz szablonu, po którym skanuje sweep 2.5 — inaczej
    // ograniczenie nie zadziałałoby na realnej ścieżce dosyłki.
    expect(sql.dispatch[0].template_key).toBe("voucher_purchase_confirmation")
    expect(result.dispatch_id).toBe(sql.dispatch[0].dispatch_id)
    expect(logger.entries.some((e) => e.level === "error")).toBe(true)
  })

  it("Story 5.7 AC2: nieudany odczyt tabeli ma WŁASNY kod (migracja vs sync)", async () => {
    const { deps } = makeDeps({
      runtimeConfig: null,
      runtimeConfigDegraded: true,
    })

    const result = await handleVoucherPurchaseDelivery(envelope("ISSUED"), deps)

    expect(result.error_code).toBe(
      "VOUCHER_DELIVERY_MARKET_RUNTIME_CONFIG_UNAVAILABLE",
    )
  })

  it("Story 5.7 AC2: pusty support_email w tabeli NIE degraduje do env", async () => {
    const { deps, dispatchCalls } = makeDeps({
      runtimeConfig: { ...DEFAULT_RUNTIME_CONFIG, support_email: null },
      env: {
        GP_STOREFRONT_URL_BONBEAUTY: "https://dev.bonbeauty.pl",
        GP_ENV: "dev",
        GP_INSTANCE_ID: ENTITLEMENT_ID,
        SUPPORT_EMAIL: "z-env@bonbeauty.pl",
      },
    })

    const result = await handleVoucherPurchaseDelivery(envelope("ISSUED"), deps)

    expect(result.outcome).toBe("failed")
    expect(dispatchCalls).toHaveLength(0)
  })

  it("brak voucher_code → graceful skip (mail bez kodu nie spełnia AC4)", async () => {
    const { deps, sql, dispatchCalls } = makeDeps({
      source: {
        buyer_email: BUYER_EMAIL,
        voucher_code: null,
        market_id: MARKET_ID,
      },
    })

    const result = await handleVoucherPurchaseDelivery(envelope("ISSUED"), deps)

    expect(result.outcome).toBe("skipped_missing_voucher_code")
    expect(dispatchCalls).toHaveLength(0)
    expect(sql.dispatch).toHaveLength(0)
  })
})

// ── AC2: defensywność + zero PII ───────────────────────────────────────────

describe("AC2 — defensywność: graceful skip + log bez PII, nigdy rzucony wyjątek", () => {
  it("brak encji źródłowej → graceful skip + log z market_id i przyczyną", async () => {
    const { deps, logger, dispatchCalls } = makeDeps({ source: null })

    const result = await handleVoucherPurchaseDelivery(envelope("ISSUED"), deps)

    expect(result.outcome).toBe("skipped_source_not_found")
    expect(dispatchCalls).toHaveLength(0)
    expect(
      logger.entries.some(
        (e) => e.level === "warn" && e.message.includes("brak encji źródłowej"),
      ),
    ).toBe(true)
  })

  it("brak adresu odbiorcy → graceful skip, ZERO wierszy w ledgerze", async () => {
    const { deps, sql, dispatchCalls } = makeDeps({
      source: {
        buyer_email: null,
        voucher_code: VOUCHER_CODE,
        market_id: MARKET_ID,
      },
    })

    const result = await handleVoucherPurchaseDelivery(envelope("ISSUED"), deps)

    expect(result.outcome).toBe("skipped_missing_recipient")
    expect(dispatchCalls).toHaveLength(0)
    expect(sql.dispatch).toHaveLength(0)
  })

  it("LOW#6 (code-review 2.4): brak buyer-maila + brak konfiguracji base URL + NIE-prezent → skip cichy, NIE fałszywy `failed` konfiguracji", async () => {
    // Zamówienie importowe/admin: bez buyer_email, bez kontraktu prezentu, na
    // rynku bez skonfigurowanego GP_STOREFRONT_URL. Przed poprawką: subscriber
    // wchodził w bramkę base URL mimo braku odbiorcy i zwracał `failed` +
    // `VOUCHER_DELIVERY_STOREFRONT_URL_NOT_CONFIGURED` — fałszywy sygnał awarii
    // konfiguracji dla przypadku, w którym nie było w ogóle komu nic wysłać.
    const { deps, sql, dispatchCalls } = makeDeps({
      source: {
        buyer_email: null,
        voucher_code: VOUCHER_CODE,
        market_id: MARKET_ID,
      },
      env: { GP_ENV: "dev", GP_INSTANCE_ID: ENTITLEMENT_ID },
    })

    const result = await handleVoucherPurchaseDelivery(envelope("ISSUED"), deps)

    expect(result.outcome).toBe("skipped_missing_recipient")
    expect(result.error_code).toBeNull()
    expect(result.handoff).toEqual({
      outcome: "skipped_not_eligible",
      dispatch_id: null,
      locale: null,
      error_code: null,
      skip_reason: "not_gift",
    })
    expect(dispatchCalls).toHaveLength(0)
    expect(sql.dispatch).toHaveLength(0)
  })

  it("event bez entitlement_id → graceful skip", async () => {
    const { deps } = makeDeps({})
    const result = await handleVoucherPurchaseDelivery(
      { payload: { to_state: "ISSUED" } },
      deps,
    )
    expect(result.outcome).toBe("skipped_missing_entitlement_id")
  })

  it("awaria projekcji źródłowej NIE rzuca (konsumpcja eventu nie może się wywrócić)", async () => {
    const { deps } = makeDeps({ sourceError: new Error("PG down") })

    await expect(
      handleVoucherPurchaseDelivery(envelope("ISSUED"), deps),
    ).resolves.toMatchObject({ outcome: "skipped_source_not_found" })
  })

  it("awaria ledgera → NIE wysyłamy (wysyłka bez rezerwacji łamie NFR3)", async () => {
    const brokenLedger: PurchaseDeliveryDeps["ledger"] = {
      async reserveDispatch() {
        throw new DispatchLedgerError(
          "ledger down",
          "VOUCHER_DELIVERY_LEDGER_UNAVAILABLE",
        )
      },
      async markSent() {
        return false
      },
      async markFailed() {
        return false
      },
      async findByIdentity() {
        return null
      },
    }
    const { deps, dispatchCalls } = makeDeps({ ledgerOverride: brokenLedger })

    const result = await handleVoucherPurchaseDelivery(envelope("ISSUED"), deps)

    expect(result.outcome).toBe("failed")
    expect(result.error_code).toBe("VOUCHER_DELIVERY_LEDGER_UNAVAILABLE")
    expect(dispatchCalls).toHaveLength(0)
  })

  it("awaria wysyłki NIE rzuca i zapisuje `failed` z KODEM błędu (nie treścią providera)", async () => {
    const sql = new FakeSql()
    const { deps, logger } = makeDeps({
      sql,
      dispatchImpl: async () => {
        const error = new Error(
          "Brevo 400: recipient Kupujaca@Example.Test rejected",
        ) as Error & { code: string }
        error.code = "BREVO_TEMPLATE_NOT_CONFIGURED"
        throw error
      },
    })

    const result = await handleVoucherPurchaseDelivery(envelope("ISSUED"), deps)

    expect(result.outcome).toBe("failed")
    expect(sql.dispatch[0].status).toBe("failed")
    expect(sql.dispatch[0].error_code).toBe("BREVO_TEMPLATE_NOT_CONFIGURED")
    // Treść odpowiedzi providera (z adresem!) NIE trafia do ledgera ani logów.
    const trace = JSON.stringify({
      d: sql.dispatch,
      a: sql.audit,
      l: logger.entries,
    })
    expect(trace).not.toContain("Kupujaca@Example.Test")
    expect(trace).not.toContain("rejected")
  })

  it("ŻADEN log ani wiersz nie zawiera adresu e-mail na ścieżce sukcesu (D-70)", async () => {
    const { deps, sql, logger } = makeDeps({})

    await handleVoucherPurchaseDelivery(envelope("ISSUED"), deps)

    const trace = JSON.stringify({
      d: sql.dispatch,
      a: sql.audit,
      l: logger.entries,
    })
    expect(trace).not.toContain("Kupujaca")
    expect(trace.toLowerCase()).not.toContain("kupujaca@example.test")
    expect(trace).not.toContain("@example.test")
    // Do ledgera/audytu idzie wyłącznie hash.
    expect(sql.dispatch[0].recipient_hash).toBe(hashRecipientEmail(BUYER_EMAIL))
  })

  it("adres pojawia się WYŁĄCZNIE w polu `to` payloadu (wymóg kanału)", async () => {
    const { deps, dispatchCalls } = makeDeps({})
    await handleVoucherPurchaseDelivery(envelope("ISSUED"), deps)

    const { to, ...rest } = dispatchCalls[0]
    expect(to).toBe(BUYER_EMAIL)
    expect(JSON.stringify(rest)).not.toContain("Kupujaca")
    expect(JSON.stringify(rest)).not.toContain("@example.test")
  })
})

// ── AC6b: market_id z danych domenowych ────────────────────────────────────

describe("AC6b — market_id z danych domenowych, nie z GP_DEFAULT_MARKET_ID", () => {
  it("preferuje `scope.market_id` koperty", async () => {
    const { deps, dispatchCalls, logger } = makeDeps({
      source: {
        ...DEFAULT_SOURCE,
        market_id: null,
        purchase_locale: "pl",
      },
      env: {
        GP_STOREFRONT_URL_BONBEAUTY: "https://dev.bonbeauty.pl",
        GP_DEFAULT_MARKET_ID: "zly-rynek",
        GP_ENV: "dev",
        GP_INSTANCE_ID: ENTITLEMENT_ID,
      },
    })

    await handleVoucherPurchaseDelivery(envelope("ISSUED"), deps)

    expect((dispatchCalls[0].data as Record<string, unknown>).market_id).toBe(
      MARKET_ID,
    )
    // Brak `warn` fallbacku na ścieżce produkcyjnej.
    expect(
      logger.entries.some((e) =>
        e.message.includes("[notification-market-context]"),
      ),
    ).toBe(false)
  })

  it("gdy koperta nie niesie rynku, bierze go z projekcji źródłowej", async () => {
    const { deps, dispatchCalls, logger } = makeDeps({
      source: {
        ...DEFAULT_SOURCE,
        market_id: "bongarden",
        purchase_locale: "pl",
      },
      // Baza deep-linku jest per rynek (5.7 AC6.2), więc rynek z projekcji
      // musi mieć własny klucz — brak globalnego fallbacku jest tu POINTĄ.
      env: {
        GP_STOREFRONT_URL_BONGARDEN: "https://dev.bongarden.pl",
        GP_ENV: "dev",
        GP_INSTANCE_ID: ENTITLEMENT_ID,
      },
    })

    await handleVoucherPurchaseDelivery(
      { payload: { entitlement_id: ENTITLEMENT_ID, to_state: "ISSUED" } },
      deps,
    )

    expect((dispatchCalls[0].data as Record<string, unknown>).market_id).toBe(
      "bongarden",
    )
    expect(
      logger.entries.some((e) =>
        e.message.includes("[notification-market-context]"),
      ),
    ).toBe(false)
  })

  it("dopiero brak rynku w danych domenowych daje GŁOŚNY fallback konfiguracyjny", async () => {
    const { deps, dispatchCalls, logger } = makeDeps({
      source: {
        ...DEFAULT_SOURCE,
        market_id: null,
        purchase_locale: "pl",
      },
      env: {
        GP_STOREFRONT_URL_BONBEAUTY: "https://dev.bonbeauty.pl",
        GP_DEFAULT_MARKET_ID: "bonbeauty",
        GP_ENV: "dev",
        GP_INSTANCE_ID: ENTITLEMENT_ID,
      },
    })

    await handleVoucherPurchaseDelivery(
      { payload: { entitlement_id: ENTITLEMENT_ID, to_state: "ISSUED" } },
      deps,
    )

    expect((dispatchCalls[0].data as Record<string, unknown>).market_id).toBe(
      "bonbeauty",
    )
    expect(
      logger.entries.some(
        (e) =>
          e.level === "warn" &&
          e.message.includes("[notification-market-context]"),
      ),
    ).toBe(true)
  })
})

// ── Findingi review 2.3 (R-2.3-M3 / M4 / M6 / L9) ──────────────────────────

describe("R-2.3-M3 — kod błędu przeżywa przepakowanie przez moduł Notification Medusy", () => {
  /**
   * Kształt błędu wytwarzany PRODUKCYJNIE: moduł Notification Medusy robi
   * `new MedusaError(UNEXPECTED_STATE, "Failed to send notification with id …")`
   * BEZ trzeciego argumentu (czyli bez `code`), a `promiseAll({ aggregateErrors:
   * true })` opakowuje to w ZWYKŁY `Error`. Ani `error_code`, ani `code` nie
   * istnieją na obiekcie, który dociera do subscribera.
   */
  function medusaRewrapped(providerErrorCode: string): Error {
    const providerMessage =
      `[notification-brevo] dispatch failed for template 'voucher_purchase_confirmation': ` +
      `${formatErrorCodeMarker(providerErrorCode)} ${providerErrorCode}`
    return new Error(
      `Failed to send notification with id noti_01:\n${providerMessage}`,
    )
  }

  it("wyciąga kod z markera, gdy `code`/`error_code` NIE przeżyły opakowań", async () => {
    const { deps, sql } = makeDeps({
      dispatchImpl: async () => {
        throw medusaRewrapped("BREVO_TEMPLATE_NOT_CONFIGURED")
      },
    })

    const result = await handleVoucherPurchaseDelivery(envelope("ISSUED"), deps)

    expect(result.outcome).toBe("failed")
    expect(result.error_code).toBe("BREVO_TEMPLATE_NOT_CONFIGURED")
    expect(sql.dispatch[0].error_code).toBe("BREVO_TEMPLATE_NOT_CONFIGURED")
  })

  it("nie fabrykuje zagnieżdżonego nośnika błędu, którego Medusa 2.14.2 nie tworzy", async () => {
    const { deps, sql } = makeDeps({
      dispatchImpl: async () => {
        const providerError = new Error(
          `Brevo sender missing ${formatErrorCodeMarker("BREVO_SENDER_NOT_CONFIGURED")}`,
        )
        const aggregate = new Error(
          "Failed to send notification with id noti_01",
        ) as Error & {
          cause?: Error
          errors?: Error[]
        }
        aggregate.cause = providerError
        aggregate.errors = [providerError]
        throw aggregate
      },
    })

    const result = await handleVoucherPurchaseDelivery(envelope("ISSUED"), deps)

    expect(result.error_code).toBe("VOUCHER_DELIVERY_DISPATCH_FAILED")
    expect(sql.dispatch[0].error_code).toBe("VOUCHER_DELIVERY_DISPATCH_FAILED")
  })

  it("odrzuca zagnieżdżony code poza taksonomią zamiast zapisać go dosłownie", async () => {
    const { deps, sql } = makeDeps({
      dispatchImpl: async () => {
        throw Object.assign(new Error("provider rejected"), {
          code: "bad code with details",
        })
      },
    })

    await handleVoucherPurchaseDelivery(envelope("ISSUED"), deps)
    expect(sql.dispatch[0].error_code).toBe("VOUCHER_DELIVERY_DISPATCH_FAILED")
  })

  it("rozróżnia FLOW_DISABLED od awarii szablonu (sygnał kierunkowy dla triage'u)", async () => {
    const { deps, sql } = makeDeps({
      dispatchImpl: async () => {
        throw medusaRewrapped("FLOW_DISABLED")
      },
    })

    await handleVoucherPurchaseDelivery(envelope("ISSUED"), deps)
    expect(sql.dispatch[0].error_code).toBe("FLOW_DISABLED")
  })

  it("test-the-test: bez markera kod jest generyczny (to był stan przed poprawką)", async () => {
    const { deps, sql } = makeDeps({
      dispatchImpl: async () => {
        throw new Error("Failed to send notification with id noti_01:\nboom")
      },
    })

    await handleVoucherPurchaseDelivery(envelope("ISSUED"), deps)
    expect(sql.dispatch[0].error_code).toBe("VOUCHER_DELIVERY_DISPATCH_FAILED")
  })

  it("marker NIE przepuszcza treści komunikatu do ledgera ani do logów (D-70)", async () => {
    const { deps, sql, logger } = makeDeps({
      dispatchImpl: async () => {
        throw new Error(
          `Failed to send notification with id noti_01:\n` +
            `${formatErrorCodeMarker("BREVO_RECIPIENT_REJECTED")} rejected ${BUYER_EMAIL}`,
        )
      },
    })

    await handleVoucherPurchaseDelivery(envelope("ISSUED"), deps)

    const trace = JSON.stringify({
      d: sql.dispatch,
      a: sql.audit,
      l: logger.entries,
    })
    expect(sql.dispatch[0].error_code).toBe("BREVO_RECIPIENT_REJECTED")
    expect(trace).not.toContain("rejected")
    expect(trace).not.toContain("Kupujaca")
  })
})

/**
 * Pozycja 2 (2026-08-02) — ledger MUSI unosic odpowiedz providera.
 *
 * Ksztalt z zywego zakupu (zamowienie 18, 2026-08-01): obie koperty wpadly do
 * `voucher_delivery_dispatch` jako `failed` z generycznym
 * `VOUCHER_DELIVERY_DISPATCH_FAILED` i NICZYM wiecej. Realna przyczyna — HTTP
 * 401 `unauthorized`, "unrecognised IP address 37.31.141.48", czyli wlaczona
 * autoryzacja IP po stronie konta Brevo — byla objawowo nieodrozninalna od
 * bledu kodu i wyszla dopiero z recznego odpytania API providera.
 */
describe("odpowiedz providera w ledgerze (HTTP 401 z zywego zakupu)", () => {
  /** Dokladnie ta odpowiedz, ktora zablokowala dostawe 2026-08-01. */
  const LIVE_401_DETAIL =
    "We have detected you are using an unrecognised IP address <redacted:ip>. " +
    "If you performed this action make sure to add the new IP address in this link: " +
    "https://app.brevo.com/security/authorised_ips"

  /**
   * Komunikat DOKLADNIE takiego ksztaltu, jaki dociera do subscribera na
   * produkcji: wyjatek providera przepakowany przez modul Notification Medusy
   * (`Failed to send notification with id …:\n` + `e.message`).
   */
  function medusaRewrappedBrevo401(): Error {
    return new Error(
      "Failed to send notification with id noti_01:\n" +
        "Brevo provider request failed (BREVO_UNAUTHORIZED, HTTP 401) " +
        `${formatErrorCodeMarker("BREVO_UNAUTHORIZED")} ` +
        "[gp_provider_status=401] " +
        `[gp_provider_detail=${LIVE_401_DETAIL}]`,
    )
  }

  it("zapisuje kod HTTP i zredagowany komunikat providera zamiast samego fallbacku", async () => {
    const { deps, sql } = makeDeps({
      dispatchImpl: async () => {
        throw medusaRewrappedBrevo401()
      },
    })

    const result = await handleVoucherPurchaseDelivery(envelope("ISSUED"), deps)

    expect(result.outcome).toBe("failed")
    // Klasa bledu przestaje byc generyczna...
    expect(sql.dispatch[0].error_code).toBe("BREVO_UNAUTHORIZED")
    // ...a operator widzi w ledgerze PRZYCZYNE, nie tylko fakt porazki.
    expect(sql.dispatch[0].provider_status_code).toBe(401)
    expect(sql.dispatch[0].provider_message).toContain(
      "unrecognised IP address",
    )
    // Audyt append-only niesie to samo — retry skasuje podsumowanie, historia zostaje.
    expect(sql.audit.at(-1)?.provider_status_code).toBe(401)
    expect(sql.audit.at(-1)?.provider_message).toContain(
      "unrecognised IP address",
    )
  })

  it("nie zapisuje PII ani sekretu z odpowiedzi providera (D-70)", async () => {
    const { deps, sql, logger } = makeDeps({
      dispatchImpl: async () => {
        throw new Error(
          "Failed to send notification with id noti_01:\n" +
            `${formatErrorCodeMarker("BREVO_UNAUTHORIZED")} ` +
            "[gp_provider_status=401] " +
            `[gp_provider_detail=rejected ${BUYER_EMAIL} from 37.31.141.48 ` +
            "key xkeysib-0123456789abcdef0123456789abcdef]",
        )
      },
    })

    await handleVoucherPurchaseDelivery(envelope("ISSUED"), deps)

    const trace = JSON.stringify({
      d: sql.dispatch,
      a: sql.audit,
      l: logger.entries,
    })
    expect(sql.dispatch[0].provider_status_code).toBe(401)
    // Konsument redaguje PONOWNIE — nie ufa temu, ze ktos wyzej zrobil to dobrze.
    expect(trace).not.toContain(BUYER_EMAIL)
    expect(trace).not.toContain("37.31.141.48")
    expect(trace).not.toContain("xkeysib-0123456789abcdef0123456789abcdef")
    expect(String(sql.dispatch[0].provider_message)).toContain(
      "<redacted:email>",
    )
    expect(String(sql.dispatch[0].provider_message)).toContain("<redacted:ip>")
  })

  it("porazka pre-flight (nic nie poszlo do providera) zostawia oba pola null", async () => {
    const { deps, sql } = makeDeps({
      dispatchImpl: async () => {
        // Brak szablonu = fail PRZED dotknieciem providera: jest kod klasy,
        // nie ma odpowiedzi HTTP i nie ma czego cytowac.
        throw new Error(
          "Failed to send notification with id noti_01:\n" +
            `${formatErrorCodeMarker("BREVO_TEMPLATE_NOT_CONFIGURED")} ` +
            "BREVO_TEMPLATE_NOT_CONFIGURED",
        )
      },
    })

    await handleVoucherPurchaseDelivery(envelope("ISSUED"), deps)

    expect(sql.dispatch[0].error_code).toBe("BREVO_TEMPLATE_NOT_CONFIGURED")
    // `null` jest tu INFORMACJA ("nic nie poszlo do providera"), nie brakiem danych.
    expect(sql.dispatch[0].provider_status_code).toBeNull()
    expect(sql.dispatch[0].provider_message).toBeNull()
  })

  it("udana wysylka kasuje diagnostyke poprzedniej porazki z podsumowania", async () => {
    let attempt = 0
    const { deps, sql } = makeDeps({
      dispatchImpl: async () => {
        attempt += 1
        if (attempt === 1) throw medusaRewrappedBrevo401()
        return [{ id: "noti_02", external_id: "brevo-msg-99" }]
      },
    })

    await handleVoucherPurchaseDelivery(envelope("ISSUED"), deps)
    expect(sql.dispatch[0].provider_status_code).toBe(401)

    await handleVoucherPurchaseDelivery(envelope("ACTIVE"), deps)

    expect(sql.dispatch[0].status).toBe("sent")
    // Wiersz `sent` z HTTP 401 poprzedniej proby czytalby sie jak
    // "poszlo mimo bledu". Slad porazki zyje w tabeli audytu.
    expect(sql.dispatch[0].provider_status_code).toBeNull()
    expect(sql.dispatch[0].provider_message).toBeNull()
    expect(sql.audit.some((a) => a.provider_status_code === 401)).toBe(true)
  })
})

describe("R-2.3-M4 — provider_message_id to identyfikator PROVIDERA, nie Medusy", () => {
  it("czyta `createdNotifications[].external_id` z realnego kształtu odpowiedzi Medusy", async () => {
    const { deps, sql } = makeDeps({
      dispatchImpl: async () => ({
        createdNotifications: [
          { id: "noti_01JMEDUSA", external_id: "brevo-msg-created-77" },
        ],
      }),
    })

    const result = await handleVoucherPurchaseDelivery(envelope("ISSUED"), deps)

    expect(result.outcome).toBe("sent")
    expect(sql.dispatch[0].provider_message_id).toBe("brevo-msg-created-77")
  })

  it("czyta `external_id` (tam Medusa zapisuje ID providera), nie `id`", async () => {
    const { deps, sql } = makeDeps({
      dispatchImpl: async () => [
        { id: "noti_01JMEDUSA", external_id: "brevo-msg-77" },
      ],
    })

    const result = await handleVoucherPurchaseDelivery(envelope("ISSUED"), deps)

    expect(result.outcome).toBe("sent")
    expect(sql.dispatch[0].provider_message_id).toBe("brevo-msg-77")
  })

  it("dedup Medusy (pusta lista notyfikacji) → provider_message_id `null`, nie błąd", async () => {
    const { deps, sql } = makeDeps({ dispatchImpl: async () => [] })

    const result = await handleVoucherPurchaseDelivery(envelope("ISSUED"), deps)

    expect(result.outcome).toBe("sent")
    expect(sql.dispatch[0].provider_message_id).toBeNull()
  })
})

describe("R-2.3-M6 — degradacja konfiguracji locale NIE degraduje maila do locale domyślnego", () => {
  it("konfiguracja locale nieznana + locale zakupu `ua` → `failed`, NIE mail po polsku", async () => {
    const { deps, sql, dispatchCalls, logger } = makeDeps({
      source: {
        ...DEFAULT_SOURCE,
        market_id: MARKET_ID,
        purchase_locale: "ua",
      },
      locales: { default: "pl", supported: ["pl"] },
      localesDegraded: true,
    })

    const result = await handleVoucherPurchaseDelivery(envelope("ISSUED"), deps)

    expect(result.outcome).toBe("failed")
    expect(result.error_code).toBe(MARKET_LOCALES_UNAVAILABLE_ERROR_CODE)
    // Maila nie ma — to błąd konfiguracji, nie nieudana wysyłka. Wiersz
    // OGRANICZAJĄCY jednak powstaje (fix-round 5.7) i niesie locale ŻĄDANE,
    // czyli to, którego rynek rzekomo nie wspiera — nie cichy fallback `pl`.
    expect(dispatchCalls).toHaveLength(0)
    expect(sql.dispatch).toHaveLength(1)
    expect(sql.dispatch[0].status).toBe("failed")
    expect(sql.dispatch[0].error_code).toBe(
      MARKET_LOCALES_UNAVAILABLE_ERROR_CODE,
    )
    expect(sql.dispatch[0].locale).toBe("ua")
    expect(logger.entries.some((e) => e.level === "error")).toBe(true)
  })

  it("konfiguracja locale ZNANA + locale spoza listy rynku → legalny fallback (bez zmiany zachowania)", async () => {
    const { deps, dispatchCalls } = makeDeps({
      source: {
        ...DEFAULT_SOURCE,
        market_id: MARKET_ID,
        purchase_locale: "ua",
      },
      locales: { default: "pl", supported: ["pl"] },
      localesDegraded: false,
    })

    const result = await handleVoucherPurchaseDelivery(envelope("ISSUED"), deps)

    expect(result.outcome).toBe("sent")
    expect(result.locale).toBe("pl")
    expect(dispatchCalls).toHaveLength(1)
  })

  it("degradacja BEZ locale w danych domenowych → wysyłka w `locales.default` (AC3)", async () => {
    const { deps, dispatchCalls } = makeDeps({
      source: {
        ...DEFAULT_SOURCE,
        market_id: MARKET_ID,
        purchase_locale: null,
      },
      localesDegraded: true,
    })

    const result = await handleVoucherPurchaseDelivery(envelope("ISSUED"), deps)

    expect(result.outcome).toBe("sent")
    expect(dispatchCalls).toHaveLength(1)
  })
})

describe("R-2.3-L9 — porzucone `queued` jest widoczne jako `warn`, nie `info`", () => {
  function ledgerInFlight(
    queuedAt: string | null,
  ): PurchaseDeliveryDeps["ledger"] {
    return {
      async reserveDispatch() {
        return {
          outcome: "in_flight",
          dispatch_id: "dispatch-stale",
          status: "queued",
          attempt_count: 1,
          queued_at: queuedAt,
        }
      },
      async markSent() {
        return true
      },
      async markFailed() {
        return true
      },
      async findByIdentity() {
        return null
      },
    }
  }

  const NOW = new Date("2026-07-26T12:00:00.000Z")

  it("`queued` starsze niż próg → `warn` z odesłaniem do sweepa 2.5", async () => {
    const { deps, logger } = makeDeps({
      ledgerOverride: ledgerInFlight(
        new Date(
          NOW.getTime() - STALE_QUEUED_THRESHOLD_MS - 1_000,
        ).toISOString(),
      ),
    })
    deps.now = () => NOW

    const result = await handleVoucherPurchaseDelivery(envelope("ISSUED"), deps)

    expect(result.outcome).toBe("skipped_in_flight")
    const warned = logger.entries.find(
      (e) => e.level === "warn" && e.message.includes("porzucona"),
    )
    expect(warned).toBeDefined()
    expect(warned?.meta).toMatchObject({ stale_queued: true })
  })

  it("świeże `queued` (realnie w locie) zostaje `info` — bez fałszywego alarmu", async () => {
    const { deps, logger } = makeDeps({
      ledgerOverride: ledgerInFlight(
        new Date(NOW.getTime() - 1_000).toISOString(),
      ),
    })
    deps.now = () => NOW

    await handleVoucherPurchaseDelivery(envelope("ISSUED"), deps)

    expect(logger.entries.some((e) => e.level === "warn")).toBe(false)
    expect(
      logger.entries.some(
        (e) => e.level === "info" && e.message.includes("inny konsument"),
      ),
    ).toBe(true)
  })
})

// ── Story 1.5 (AC4) — decyzja PO 2026-12-01 pkt 54: strażnik placeholderów ──

describe("Story 1.5 AC4 — placeholder market.yaml zatrzymuje wysyłkę maila (fail-closed)", () => {
  it.each([
    ["platform@example.com", "https://dev.bonbeauty.pl", ["support_email"]],
    ["test@testmarketb.dev.local", "testmarketb.dev.local", ["support_email", "market_url"]],
    ["kontakt@bonbeauty.pl", "https://shop.example.org", ["market_url"]],
    ["kontakt@bonbeauty.pl", "https://dev.bonbeauty.pl", []],
  ])("findMarketContactPlaceholders(%s, %s) ⇒ %j", (supportEmail, marketUrl, expected) => {
    expect(findMarketContactPlaceholders({ supportEmail, marketUrl })).toEqual(expected)
  })

  it.each([
    ["platform@example.com", "https://dev.bonbeauty.pl"],
    ["kontakt@bonbeauty.pl", "https://testmarketb.dev.local"],
  ])("kontakt rynku %s / %s ⇒ nazwany błąd rynku, zero wysyłki", async (support_email, market_url) => {
    const { deps, sql, dispatchCalls } = makeDeps({
      runtimeConfig: { ...DEFAULT_RUNTIME_CONFIG, support_email, market_url },
    })

    const result = await handleVoucherPurchaseDelivery(envelope("ISSUED"), deps)

    expect(dispatchCalls).toHaveLength(0)
    expect(result.outcome).toBe("failed")
    expect(result.error_code).toBe(MARKET_RUNTIME_CONFIG_PLACEHOLDER_ERROR_CODE)
    expect(result.market_id).toBe(MARKET_ID)
    expect(sql.dispatch[0]?.error_code).toBe(MARKET_RUNTIME_CONFIG_PLACEHOLDER_ERROR_CODE)
  })

  it("kontrola dodatnia: realny kontakt rynku ⇒ mail wychodzi", async () => {
    const { deps, dispatchCalls } = makeDeps({})
    const result = await handleVoucherPurchaseDelivery(envelope("ISSUED"), deps)
    expect(result.outcome).toBe("sent")
    expect(dispatchCalls).toHaveLength(1)
  })
})
