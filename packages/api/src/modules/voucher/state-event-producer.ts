/**
 * state-event-producer.ts — v1.17.0 Story 4.3 (FR-7 T1, AD-59, ADR-269 T3-A,
 * DW-15-308, DW-15-319, KU-59.5).
 *
 * Wspólne okablowanie producentów zmiany stanu uprawnienia:
 *  - `pgClientOutboxTrx(client)` — klient transakcji producenta (połączenie z
 *    `PG_CONNECTION` przez `resolveMoneyPathPgPool`, dialekt `$N`, po `BEGIN`)
 *    jako uchwyt transakcji outboxu 4.2. Żadnej własnej puli.
 *  - `appendStateEventOnClient(client, event)` — koperta zapisana jako wiersz
 *    outboxu w TEJ SAMEJ transakcji co zmiana stanu.
 *  - `resolveProducerEventBus(scope, producer)` — fabryka producenta odmawia
 *    utworzenia, gdy `Modules.EVENT_BUS` się nie rozwiązuje (nazwany kod, NIE
 *    `catch → undefined`; NFR-4, KU-59.5).
 *
 * @module modules/voucher/state-event-producer
 */
import { requireRuntimeInstanceId } from "../../lib/runtime-instance-identity"
import { emitStructuredAlert } from "../../lib/alert-emit"
import { Modules } from "@medusajs/framework/utils"

import { appendOutboxEvent, type OutboxKnexLike } from "./domain-event-outbox"

export const STATE_EVENT_PRODUCER_BUS_UNRESOLVED =
  "GP_STATE_EVENT_PRODUCER_BUS_UNRESOLVED" as const

export class StateEventProducerError extends Error {
  readonly error_code = STATE_EVENT_PRODUCER_BUS_UNRESOLVED
  constructor(
    readonly producer: string,
    message: string
  ) {
    super(`${STATE_EVENT_PRODUCER_BUS_UNRESOLVED}: [${producer}] ${message}`)
    this.name = "StateEventProducerError"
  }
}

export type ProducerEventBus = {
  emit: (message: { name: string; data: unknown }) => Promise<unknown>
}

/** Szyna zdarzeń producenta albo nazwany błąd — nigdy cichy brak szyny. */
export function resolveProducerEventBus(
  scope: { resolve: (key: string) => unknown },
  producer: string
): ProducerEventBus {
  let resolved: unknown
  try {
    resolved = scope.resolve(Modules.EVENT_BUS)
  } catch (err) {
    throw new StateEventProducerError(
      producer,
      `Modules.EVENT_BUS nie rozwiązuje się: ${err instanceof Error ? err.message : String(err)}`
    )
  }
  if (!resolved || typeof (resolved as { emit?: unknown }).emit !== "function") {
    throw new StateEventProducerError(producer, "Modules.EVENT_BUS bez emit() — odmowa utworzenia producenta")
  }
  return resolved as ProducerEventBus
}

type PgQueryClient = {
  query: (text: string, values?: ReadonlyArray<unknown>) => Promise<unknown>
}

/**
 * Klient `pg` w otwartej transakcji producenta jako uchwyt outboxu. Outbox
 * buduje SQL w dialekcie Knexa (`?`), więc adapter numeruje placeholdery
 * z powrotem na `$N` (SQL outboxu nie używa operatora `?`).
 */
export function pgClientOutboxTrx(client: PgQueryClient): OutboxKnexLike {
  return {
    isTransaction: true,
    raw: async (sql: string, bindings: readonly unknown[] = []) => {
      let i = 0
      const text = sql.replace(/\?/g, () => `$${++i}`)
      if (i !== bindings.length) {
        throw new Error(`pgClientOutboxTrx: ${i} placeholderów vs ${bindings.length} wartości`)
      }
      return client.query(text, bindings)
    },
  }
}

/** Koperta zmiany stanu jako wiersz outboxu w transakcji producenta. */
export async function appendStateEventOnClient(
  client: PgQueryClient,
  event: unknown
): Promise<{ outbox_id: string; inserted: boolean }> {
  return appendOutboxEvent(pgClientOutboxTrx(client), event)
}

/**
 * AD-78 (KU-59.4): wiersz operacji BEZ rynku. Producent nie emituje koperty
 * rynku z wartownikiem (`"platform"`/`"unknown"`), tylko zapisuje wiersz o
 * zakresie INSTANCJI (`market_id: null`), czytany kontekstem operatorskim.
 */
export type InstanceScopedRecord = {
  scope: { instance_id: string; market_id: null }
  event_type: string
  occurred_at: string
  idempotency_key: string
  entitlement_id: string
  payload: Record<string, unknown>
}

/** Rynek koperty z danych domenowych albo `null` — nigdy wartownik. */
export function resolveEnvelopeMarketId(
  ...candidates: Array<string | null | undefined>
): string | null {
  for (const c of candidates) {
    if (typeof c === "string" && c.trim() !== "") return c
  }
  return null
}

/** Zapis wiersza o zakresie instancji w `instance_state_event_record` (ta sama transakcja, RLS instancji). */
export async function appendInstanceScopedRecordOnClient(
  client: PgQueryClient,
  record: InstanceScopedRecord
): Promise<boolean> {
  assertInstanceScopedRecord(record)
  const result = await client.query(
    `INSERT INTO instance_state_event_record (id, instance_id, entitlement_id, event_type, record, occurred_at)
     VALUES ($1, $2, $3, $4, $5::jsonb, $6)
     ON CONFLICT (id) DO NOTHING`,
    [
      `instance:${record.scope.instance_id}:${record.idempotency_key}`,
      record.scope.instance_id,
      record.entitlement_id,
      record.event_type,
      JSON.stringify(record),
      record.occurred_at,
    ]
  )
  const inserted = (result as { rowCount?: number | null } | undefined)?.rowCount
  if (inserted !== 0 && inserted !== 1) throw new Error("GP_INSTANCE_RECORD_RESULT_MISSING")
  return inserted === 1

}

export const STATE_EVENT_MARKET_REQUIRED = "GP_STATE_EVENT_MARKET_REQUIRED" as const

/** Rynek koperty rynku albo nazwany błąd (bez wartownika `"unknown"`/`"platform"`). */
export function requireEnvelopeMarketId(raw: string | null | undefined, producer: string): string {
  const marketId = resolveEnvelopeMarketId(raw)
  if (marketId === null) {
    throw Object.assign(
      new Error(`${STATE_EVENT_MARKET_REQUIRED}: [${producer}] koperta rynku bez market_id — odmowa (AD-78)`),
      { error_code: STATE_EVENT_MARKET_REQUIRED }
    )
  }
  return marketId
}


export const STATE_CHANGE_MARKET_REQUIRED = "GP_STATE_CHANGE_MARKET_REQUIRED" as const
export const INSTANCE_RECORD_EVENT_TYPES = Object.freeze([
  "reissue_lost_code_refused_without_market",
  "issue_retention_refused_without_market",
  "entitlement_genesis_active_refused_without_market",
  "payment_audit.captured", "payment_audit.failed", "payment_audit.canceled", "payment_audit.refunded",
] as const)

export class StateChangeMarketRequiredError extends Error {
  readonly error_code = STATE_CHANGE_MARKET_REQUIRED
  constructor(readonly operation: string) {
    super(`${STATE_CHANGE_MARKET_REQUIRED}: ${operation} requires a market; zero state changes`)
    this.name = "StateChangeMarketRequiredError"
  }
}

export function assertInstanceScopedRecord(record: InstanceScopedRecord): void {
  if (!(INSTANCE_RECORD_EVENT_TYPES as readonly string[]).includes(record.event_type)
      || (record.event_type.endsWith("_refused_without_market") && record.payload.error_code !== STATE_CHANGE_MARKET_REQUIRED)) {
    throw Object.assign(new Error("GP_INSTANCE_RECORD_EVENT_TYPE_NOT_ALLOWED"), { error_code: "GP_INSTANCE_RECORD_EVENT_TYPE_NOT_ALLOWED" })
  }
}

export function buildStateChangeMarketRefusal(
  operation: "reissue_lost_code" | "issue_retention" | "entitlement_genesis_active",
  entitlementId: string, idempotencyKey: string, now: Date,
  payload: Record<string, unknown> = {}
): { refusal: StateChangeMarketRequiredError; record: InstanceScopedRecord } {
  const instanceId = requireRuntimeInstanceId(operation)
  const refusal = new StateChangeMarketRequiredError(operation)
  return { refusal, record: {
    scope: { instance_id: instanceId, market_id: null },
    event_type: `${operation}_refused_without_market`, occurred_at: now.toISOString(),
    idempotency_key: `refusal:${idempotencyKey}`, entitlement_id: entitlementId,
    payload: { ...payload, error_code: STATE_CHANGE_MARKET_REQUIRED, recovery_state: "pending_market_resolution" },
  } }
}

export function alarmStateChangeMarketRefusal(record: InstanceScopedRecord): void {
  emitStructuredAlert({ severity: "ERROR", code: STATE_CHANGE_MARKET_REQUIRED,
    message: "State change refused; assign a market and retry through ops recovery",
    context: { instance_id: record.scope.instance_id, event_type: record.event_type,
      entitlement_id: record.entitlement_id, order_id: record.payload.order_id ?? null,
      amount_minor: record.payload.amount_minor ?? null } })
}
