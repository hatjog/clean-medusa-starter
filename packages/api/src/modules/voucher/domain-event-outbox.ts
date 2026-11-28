/**
 * domain-event-outbox.ts — v1.17.0 Story 4.2 (AD-80, ADR-269 wariant T3-A; FR-6/FR-7/FR-11 T1,
 * DW-15-404, NFR-4).
 *
 * Koperta zdarzenia toru pieniądza (`gp.entitlements.*`, `envelope.v1`) jest WIERSZEM outboxu
 * zapisanym w TEJ SAMEJ transakcji co zmiana stanu. Uchwyt transakcji pochodzi z
 * `PG_CONNECTION` (Knex) z hookiem RLS (S1-R6) — ten moduł NIE tworzy własnej puli.
 *
 *  - `appendOutboxEvent(trx, envelope)` — zapis w transakcji mutatora. Brak uchwytu albo uchwyt
 *    spoza transakcji = nazwany błąd `GP_OUTBOX_TRANSACTION_REQUIRED` (zapis poza transakcją
 *    byłby wariantem T3-B, odrzuconym przez ADR-269). Koperta niezgodna z `envelope.v1` albo
 *    zdarzenie spoza `gp.entitlements.*` = nazwany błąd, nie ciche pominięcie.
 *  - `relayOutboxForMarket` — przekaźnik jednego rynku: kolejność `occurred_at` per uprawnienie,
 *    ponowienie z odstępem wykładniczym, po wyczerpaniu prób wiersz DLQ (ADR-239/ADR-260) i alarm.
 *  - `consumeOutboxEventOnce` — konsument idempotentny po `outbox_id` (dedup-first,
 *    `ON CONFLICT DO NOTHING`, skutek w tej samej transakcji co znacznik).
 *
 * Poza zakresem (nazwane ograniczenie): `market_created` (`gp-core/service.ts`) nie idzie przez
 * outbox; przepięcie producentów = Story 4.3, jeden mutator genezy i tranzycji = Story 4.4.
 */
import { createHash } from "crypto"

import { recordEventDeadLetter, type DlqQueryClient } from "../../lib/events/event-dead-letter"
import { redactedErrorType, type EventFailureClassification } from "../../lib/events/event-failure-classification"
import { toKnexPositionalSql } from "../../lib/knex-positional-sql"

export const DOMAIN_EVENT_OUTBOX_TABLE = "domain_event_outbox" as const
export const DOMAIN_EVENT_OUTBOX_CONSUMPTION_TABLE = "domain_event_outbox_consumption" as const
export const OUTBOX_CONTRACT_VERSION = "envelope.v1" as const
export const OUTBOX_RELAY_SOURCE_JOB = "domain-event-outbox-relay" as const
export const OUTBOX_EVENT_TYPE_RE = /^gp\.entitlements\.[a-z0-9_]+\.v[0-9]+$/
export const ALERT_CODE_OUTBOX_DEAD_LETTERED = "GP_OUTBOX_DEAD_LETTERED" as const
export const DEFAULT_OUTBOX_MAX_ATTEMPTS = 5
export const DEFAULT_OUTBOX_BACKOFF_BASE_MS = 30_000
export const DEFAULT_OUTBOX_BATCH_SIZE = 200

export type OutboxErrorCode =
  | "GP_OUTBOX_TRANSACTION_REQUIRED"
  | "GP_OUTBOX_ENVELOPE_INVALID"
  | "GP_OUTBOX_EVENT_OUT_OF_SCOPE"
  | "GP_OUTBOX_CONNECTION_UNRESOLVED"
  | "GP_OUTBOX_BUS_UNRESOLVED"
  | "GP_OUTBOX_INSTANCE_UNCONFIGURED"
  | "GP_OUTBOX_RELAY_FAILED"

export class DomainEventOutboxError extends Error {
  constructor(
    readonly error_code: OutboxErrorCode,
    message: string,
    readonly cause?: unknown
  ) {
    super(`${error_code}: ${message}`)
    this.name = "DomainEventOutboxError"
  }
}

/** Kształt uchwytu `PG_CONNECTION` (Knex) używany tutaj: `raw` + znacznik transakcji. */
export type OutboxKnexLike = {
  raw: (sql: string, bindings?: readonly unknown[]) => Promise<unknown>
  isTransaction?: boolean
  transaction?: <T>(work: (trx: OutboxKnexLike) => Promise<T>) => Promise<T>
}

export type EnvelopeV1 = {
  schema_version: "1"
  event_type: string
  occurred_at: string
  actor: "market_operator" | "vendor_user" | "end_customer" | "system"
  scope: { instance_id: string; market_id: string; vendor_id?: string | null; location_id?: string | null }
  idempotency_key: string
  correlation_id?: string
  causation_id?: string
  trace_id?: string
  payload: Record<string, unknown> & { entitlement_id?: unknown }
}

const ENVELOPE_KEYS = new Set([
  "schema_version", "event_type", "occurred_at", "actor", "scope", "idempotency_key",
  "correlation_id", "causation_id", "trace_id", "payload",
])
const SCOPE_KEYS = new Set(["instance_id", "market_id", "vendor_id", "location_id"])
const ACTORS = new Set(["market_operator", "vendor_user", "end_customer", "system"])
const ISO_DATE_TIME_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d+)?(Z|[+-]\d{2}:\d{2})$/

function nonEmpty(v: unknown): v is string {
  return typeof v === "string" && v.trim() !== ""
}

/**
 * Walidacja koperty wg `specs/contracts/events/schemas/envelope.v1.schema.json` (zamknięte
 * klucze, wymagane pola, wzorzec `event_type`, `date-time`) + wymagania outboxu: zdarzenie
 * `gp.entitlements.*` i `payload.entitlement_id` (klucz kolejności per uprawnienie).
 */
export function validateOutboxEnvelope(envelope: unknown): EnvelopeV1 {
  const fail = (why: string): never => {
    throw new DomainEventOutboxError("GP_OUTBOX_ENVELOPE_INVALID", `koperta niezgodna z envelope.v1: ${why}`)
  }
  if (!envelope || typeof envelope !== "object" || Array.isArray(envelope)) fail("nie jest obiektem")
  const e = envelope as Record<string, unknown>
  const extra = Object.keys(e).filter((k) => !ENVELOPE_KEYS.has(k))
  if (extra.length) fail(`nieznane klucze ${extra.sort().join(",")}`)
  if (e.schema_version !== "1") fail("schema_version != '1'")
  if (!nonEmpty(e.event_type)) fail("brak event_type")
  if (!/^gp\.[a-z0-9_]+\.[a-z0-9_]+\.v[0-9]+$/.test(e.event_type as string)) fail("event_type poza wzorcem")
  if (!OUTBOX_EVENT_TYPE_RE.test(e.event_type as string)) {
    throw new DomainEventOutboxError(
      "GP_OUTBOX_EVENT_OUT_OF_SCOPE",
      `${String(e.event_type)} nie jest zdarzeniem toru pieniądza (gp.entitlements.*) — outbox go nie przyjmuje`
    )
  }
  if (!nonEmpty(e.occurred_at) || !ISO_DATE_TIME_RE.test(e.occurred_at as string) || Number.isNaN(Date.parse(e.occurred_at as string))) {
    fail("occurred_at nie jest date-time")
  }
  if (!ACTORS.has(e.actor as string)) fail("actor spoza słownika")
  const scope = e.scope as Record<string, unknown> | undefined
  if (!scope || typeof scope !== "object" || Array.isArray(scope)) fail("brak scope")
  const sExtra = Object.keys(scope as object).filter((k) => !SCOPE_KEYS.has(k))
  if (sExtra.length) fail(`nieznane klucze scope ${sExtra.sort().join(",")}`)
  if (!nonEmpty(scope!.instance_id) || !nonEmpty(scope!.market_id)) fail("scope bez instance_id/market_id")
  if (!nonEmpty(e.idempotency_key)) fail("brak idempotency_key")
  for (const k of ["correlation_id", "causation_id", "trace_id"]) {
    if (k in e && typeof e[k] !== "string") fail(`${k} nie jest tekstem`)
  }
  const payload = e.payload as Record<string, unknown> | undefined
  if (!payload || typeof payload !== "object" || Array.isArray(payload)) fail("payload nie jest obiektem")
  if (!nonEmpty(payload!.entitlement_id)) fail("payload.entitlement_id wymagane dla zdarzenia toru pieniądza")
  return e as unknown as EnvelopeV1
}

export function outboxIdOf(instanceId: string, marketId: string, idempotencyKey: string): string {
  return "obx_" + createHash("sha256").update(`${instanceId}|${marketId}|${idempotencyKey}`).digest("hex").slice(0, 40)
}

function rowsOf<T>(result: unknown): T[] {
  if (Array.isArray(result)) return result as T[]
  return ((result as { rows?: T[] } | null)?.rows ?? []) as T[]
}

async function q<T = Record<string, unknown>>(db: OutboxKnexLike, sql: string, values: readonly unknown[] = []): Promise<T[]> {
  const { text, bindings } = toKnexPositionalSql(sql, values)
  return rowsOf<T>(await db.raw(text, bindings))
}

export const INSERT_OUTBOX_SQL = `
  INSERT INTO ${DOMAIN_EVENT_OUTBOX_TABLE} (
    outbox_id, instance_id, market_id, entitlement_id, event_type, contract_version,
    idempotency_key, envelope, occurred_at
  ) VALUES ($1, $2, $3, $4, $5, '${OUTBOX_CONTRACT_VERSION}', $6, $7::jsonb, $8::timestamptz)
  ON CONFLICT (outbox_id) DO NOTHING
  RETURNING outbox_id`

/**
 * Zapis koperty w transakcji mutatora. `trx` MUSI być transakcją Knexa (`isTransaction`)
 * z `PG_CONNECTION` — wiersz i zmiana stanu zatwierdzają się albo cofają razem
 * (KU-80.1/KU-80.2). Powtórka tej samej koperty (ten sam `idempotency_key`) nie mnoży wierszy.
 */
export async function appendOutboxEvent(
  trx: OutboxKnexLike | null | undefined,
  envelope: unknown
): Promise<{ outbox_id: string; inserted: boolean }> {
  if (!trx || typeof trx.raw !== "function") {
    throw new DomainEventOutboxError("GP_OUTBOX_TRANSACTION_REQUIRED", "brak uchwytu transakcji mutatora (PG_CONNECTION)")
  }
  if (trx.isTransaction !== true) {
    throw new DomainEventOutboxError(
      "GP_OUTBOX_TRANSACTION_REQUIRED",
      "uchwyt nie jest transakcją — zapis outboxu poza transakcją mutatora odrzucony (ADR-269: T3-B odrzucony)"
    )
  }
  const env = validateOutboxEnvelope(envelope)
  const id = outboxIdOf(env.scope.instance_id, env.scope.market_id, env.idempotency_key)
  const rows = await q<{ outbox_id: string }>(trx, INSERT_OUTBOX_SQL, [
    id,
    env.scope.instance_id,
    env.scope.market_id,
    env.payload.entitlement_id as string,
    env.event_type,
    env.idempotency_key,
    JSON.stringify(env),
    env.occurred_at,
  ])
  return { outbox_id: id, inserted: rows.length > 0 }
}

// ── przekaźnik ────────────────────────────────────────────────────────────

export type OutboxRow = {
  outbox_id: string
  instance_id: string
  market_id: string
  entitlement_id: string
  event_type: string
  envelope: EnvelopeV1 | string
  occurred_at: Date | string
  attempt_count: number
  next_attempt_at: Date | string
}

export const SELECT_PENDING_OUTBOX_SQL = `
  SELECT outbox_id, instance_id, market_id, entitlement_id, event_type, envelope, occurred_at,
         attempt_count, next_attempt_at
    FROM ${DOMAIN_EVENT_OUTBOX_TABLE}
   WHERE instance_id = $1 AND market_id = $2 AND delivery_state = 'pending'
   ORDER BY entitlement_id, occurred_at, outbox_id
   LIMIT $3`

export const MARK_DELIVERED_SQL = `
  UPDATE ${DOMAIN_EVENT_OUTBOX_TABLE}
     SET delivery_state = 'delivered', delivered_at = now(), attempt_count = attempt_count + 1, last_error_code = NULL
   WHERE outbox_id = $1 AND delivery_state = 'pending'`

export const MARK_RETRY_SQL = `
  UPDATE ${DOMAIN_EVENT_OUTBOX_TABLE}
     SET attempt_count = $2, next_attempt_at = $3::timestamptz, last_error_code = $4
   WHERE outbox_id = $1 AND delivery_state = 'pending'`

export const MARK_DEAD_LETTERED_SQL = `
  UPDATE ${DOMAIN_EVENT_OUTBOX_TABLE}
     SET delivery_state = 'dead_lettered', attempt_count = $2, last_error_code = $3
   WHERE outbox_id = $1 AND delivery_state = 'pending'`

export type OutboxAlarm = (alert: {
  severity: "ERROR"
  code: typeof ALERT_CODE_OUTBOX_DEAD_LETTERED
  message: string
  context: Record<string, unknown>
}) => Promise<unknown>

export type RelayOptions = {
  instanceId: string
  marketId: string
  publish: (envelope: EnvelopeV1, row: OutboxRow) => Promise<void>
  alarm: OutboxAlarm
  now?: () => Date
  maxAttempts?: number
  backoffBaseMs?: number
  batchSize?: number
}

export type RelayResult = {
  market_id: string
  delivered: string[]
  retried: string[]
  dead_lettered: Array<{ outbox_id: string; dlq_entry_id: string }>
  deferred: string[]
  skipped_locked: boolean
}

export function outboxBackoffMs(attemptCount: number, baseMs = DEFAULT_OUTBOX_BACKOFF_BASE_MS): number {
  return baseMs * 2 ** Math.max(0, attemptCount - 1)
}

function asEnvelope(row: OutboxRow): EnvelopeV1 {
  return (typeof row.envelope === "string" ? JSON.parse(row.envelope) : row.envelope) as EnvelopeV1
}

function dlqClientOf(trx: OutboxKnexLike): DlqQueryClient {
  return {
    query: async <T = Record<string, unknown>>(text: string, values?: ReadonlyArray<unknown>) => {
      const rows = await q<T>(trx, text, values ?? [])
      return { rows, rowCount: rows.length }
    },
  }
}

export function retryExhaustedClassification(err: unknown, attempts: number): EventFailureClassification {
  return {
    event_class: "unknown_fail_closed",
    reason: `unknown_fail_closed:outbox_retry_exhausted_${attempts}:${redactedErrorType(err)}`,
    dlq: {
      tier: "dlq_pending_ops_review",
      failure_mode: "FM-71-DLQ-2",
      sqlstate: null,
      is_retryable: false,
      reason: `outbox_retry_exhausted_${attempts}`,
    } as EventFailureClassification["dlq"],
  }
}

/**
 * Jeden przebieg przekaźnika dla jednego rynku. Wołający dostarcza `db` = `PG_CONNECTION`
 * w kontekście rynku (runPerRosterMarket → hook RLS). Wiersze są brane w kolejności
 * `occurred_at` per uprawnienie; pierwszy nienależny albo nieudany wiersz uprawnienia
 * wstrzymuje JEGO kolejne wiersze w tym przebiegu (kolejność nie jest łamana).
 * Publikacja i oznaczenie `delivered` są w jednej transakcji: crash między nimi =
 * ponowna publikacja (at-least-once), którą wchłania konsument idempotentny (KU-80.5).
 */
export async function relayOutboxForMarket(db: OutboxKnexLike, opts: RelayOptions): Promise<RelayResult> {
  if (typeof db?.transaction !== "function") {
    throw new DomainEventOutboxError("GP_OUTBOX_CONNECTION_UNRESOLVED", "uchwyt PG_CONNECTION bez transaction()")
  }
  const now = opts.now ?? (() => new Date())
  const maxAttempts = opts.maxAttempts ?? DEFAULT_OUTBOX_MAX_ATTEMPTS
  const result: RelayResult = {
    market_id: opts.marketId, delivered: [], retried: [], dead_lettered: [], deferred: [], skipped_locked: false,
  }
  const pendingAlarms: Array<Parameters<OutboxAlarm>[0]> = []

  await db.transaction(async (trx) => {
    const lock = await q<{ locked: boolean }>(
      trx,
      "SELECT pg_try_advisory_xact_lock(hashtext($1)) AS locked",
      [`${DOMAIN_EVENT_OUTBOX_TABLE}|${opts.instanceId}|${opts.marketId}`]
    )
    if (!lock[0]?.locked) {
      result.skipped_locked = true
      return
    }
    const rows = await q<OutboxRow>(trx, SELECT_PENDING_OUTBOX_SQL, [
      opts.instanceId, opts.marketId, opts.batchSize ?? DEFAULT_OUTBOX_BATCH_SIZE,
    ])
    const blocked = new Set<string>()
    for (const row of rows) {
      if (blocked.has(row.entitlement_id)) {
        result.deferred.push(row.outbox_id)
        continue
      }
      if (new Date(row.next_attempt_at).getTime() > now().getTime()) {
        blocked.add(row.entitlement_id)
        result.deferred.push(row.outbox_id)
        continue
      }
      await q(trx, "SAVEPOINT outbox_publish")
      try {
        await opts.publish(asEnvelope(row), row)
        await q(trx, MARK_DELIVERED_SQL, [row.outbox_id])
        await q(trx, "RELEASE SAVEPOINT outbox_publish")
        result.delivered.push(row.outbox_id)
      } catch (err) {
        await q(trx, "ROLLBACK TO SAVEPOINT outbox_publish")
        blocked.add(row.entitlement_id)
        const attempts = Number(row.attempt_count) + 1
        const code = redactedErrorType(err)
        if (attempts >= maxAttempts) {
          const dlq = await recordEventDeadLetter(dlqClientOf(trx), {
            instance_id: row.instance_id,
            market_id: row.market_id,
            source_job: OUTBOX_RELAY_SOURCE_JOB,
            event_id: row.outbox_id,
            subject_id: row.entitlement_id,
            classification: retryExhaustedClassification(err, attempts),
            occurred_at: new Date(row.occurred_at),
          })
          await q(trx, MARK_DEAD_LETTERED_SQL, [row.outbox_id, attempts, code])
          result.dead_lettered.push({ outbox_id: row.outbox_id, dlq_entry_id: dlq.dlq_entry_id })
          pendingAlarms.push({
            severity: "ERROR",
            code: ALERT_CODE_OUTBOX_DEAD_LETTERED,
            message: `Outbox toru pieniądza: wiersz ${row.outbox_id} (${row.event_type}) po ${attempts} próbach w DLQ`,
            context: {
              market_id: row.market_id, instance_id: row.instance_id, failure_id: row.outbox_id,
              dlq_entry_id: dlq.dlq_entry_id, entitlement_id: row.entitlement_id, error_type: code,
            },
          })
        } else {
          const next = new Date(now().getTime() + outboxBackoffMs(attempts, opts.backoffBaseMs))
          await q(trx, MARK_RETRY_SQL, [row.outbox_id, attempts, next.toISOString(), code])
          result.retried.push(row.outbox_id)
        }
      }
    }
  })

  // Alarm po zatwierdzeniu wiersza DLQ; porażka alarmu NIE jest cicha (NFR-4).
  const alarmFailures: string[] = []
  for (const alert of pendingAlarms) {
    try {
      await opts.alarm(alert)
    } catch (err) {
      alarmFailures.push(`${String(alert.context.failure_id)}:${redactedErrorType(err)}`)
    }
  }
  if (alarmFailures.length) {
    throw new DomainEventOutboxError(
      "GP_OUTBOX_RELAY_FAILED",
      `alarm DLQ outboxu niedostarczony dla ${alarmFailures.join(", ")} (wiersze DLQ zapisane)`
    )
  }
  return result
}

// ── konsument idempotentny ────────────────────────────────────────────────

export const INSERT_CONSUMPTION_SQL = `
  INSERT INTO ${DOMAIN_EVENT_OUTBOX_CONSUMPTION_TABLE} (consumer, outbox_id, instance_id, market_id)
  VALUES ($1, $2, $3, $4)
  ON CONFLICT (consumer, outbox_id) DO NOTHING
  RETURNING outbox_id`

/**
 * Dedup-first: znacznik `(consumer, outbox_id)` i skutek w tej samej transakcji. Drugie
 * dostarczenie tego samego wiersza nie daje drugiego skutku (KU-80.5).
 */
export async function consumeOutboxEventOnce(
  trx: OutboxKnexLike | null | undefined,
  input: { consumer: string; outbox_id: string; instance_id: string; market_id: string },
  effect: (trx: OutboxKnexLike) => Promise<void>
): Promise<{ applied: boolean }> {
  if (!trx || trx.isTransaction !== true) {
    throw new DomainEventOutboxError("GP_OUTBOX_TRANSACTION_REQUIRED", "konsument outboxu wymaga transakcji (znacznik + skutek razem)")
  }
  if (!nonEmpty(input.consumer) || !nonEmpty(input.outbox_id)) {
    throw new DomainEventOutboxError("GP_OUTBOX_ENVELOPE_INVALID", "konsument bez nazwy albo bez outbox_id")
  }
  const rows = await q(trx, INSERT_CONSUMPTION_SQL, [input.consumer, input.outbox_id, input.instance_id, input.market_id])
  if (rows.length === 0) return { applied: false }
  await effect(trx)
  return { applied: true }
}
