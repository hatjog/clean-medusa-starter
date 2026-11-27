/**
 * alert-delivery-durable.ts — v1.17.0 Story 8.1 AC1/AC2 (FR-28 T1, AD-72,
 * KU-72.3, KU-72.4, NFR-4, NFR-10).
 *
 * Reguła AD-72: alarm toru pieniądza jest ZAPISANY TRWALE przed wysłaniem.
 * `deliverAlert` (`alert-channel.ts`) zostaje jedynym wysyłającym; ten moduł
 * dokłada pod nim trwały wiersz `alert_delivery`:
 *
 *  1. `enqueueAlert` — `INSERT … ON CONFLICT DO NOTHING` na unikalnym kluczu
 *     `(source, market_key, dedup_key, alert_day)`. Deduplikacja jest w BAZIE:
 *     ten sam klucz z dwóch procesów daje jeden wiersz (KU-72.4); proces, który
 *     przegrał wyścig, NIE wysyła (`enqueued: false`).
 *  2. `attemptAlertRow` — jedna próba wysyłki zapisanego wiersza; wynik jest
 *     zapisywany na wierszu: `delivered` (+ `delivered_via`), albo `pending`
 *     z backoffem, albo — po `max_attempts` — `exhausted` z kodem
 *     `ALERT_DELIVERY_EXHAUSTED` i ERROR (NFR-4: wyczerpanie nigdy nie jest ciszą).
 *  3. `runAlertDeliveryRetry` — job ponowień: bierze wiersze `pending` po
 *     terminie (`FOR UPDATE SKIP LOCKED`) i ponawia (KU-72.3).
 *
 * Funkcje nie rzucają z powodu kanału; rzucają wyłącznie, gdy NIE DA SIĘ
 * zapisać wiersza — wołający (`makeDurableDeliver`) zamienia to na nazwany
 * alarm `ALERT_DURABLE_STORE_UNAVAILABLE` i wysyłkę bezpośrednią (nie ciszę).
 */
import { createHash } from "crypto"

import {
  ALERT_CODE_CHANNEL_ALL_FAILED,
  deliverAlert,
  sanitizeAttemptError,
  type AlertDeliveryResult,
  type DeliverAlertDeps,
} from "./alert-channel"
import { emitStructuredAlert, type StructuredAlertPayload } from "./alert-emit"

export const ALERT_DELIVERY_TABLE = "alert_delivery" as const
export const ALERT_CODE_DELIVERY_EXHAUSTED = "ALERT_DELIVERY_EXHAUSTED" as const
export const ALERT_CODE_DURABLE_STORE_UNAVAILABLE = "ALERT_DURABLE_STORE_UNAVAILABLE" as const
export const ALERT_OUTCOME_DELIVERED = "DELIVERED" as const
export const ALERT_OUTCOME_EXHAUSTED = "EXHAUSTED" as const
export const ALERT_MAX_ATTEMPTS_ENV_VAR = "GP_ALERT_MAX_ATTEMPTS" as const
export const ALERT_RETRY_BASE_MS_ENV_VAR = "GP_ALERT_RETRY_BASE_MS" as const
export const DEFAULT_MAX_ATTEMPTS = 5
export const DEFAULT_RETRY_BASE_MS = 60_000
/** Znacznik rynku dla alarmów bez rynku (NULL w indeksie unikalnym nie deduplikuje). */
export const NO_MARKET_KEY = "-" as const

export type AlertStoreClient = {
  query: <T = Record<string, unknown>>(
    text: string,
    values?: ReadonlyArray<unknown>
  ) => Promise<{ rows: T[]; rowCount?: number | null }>
}

export type AlertKey = {
  source: string
  market_id: string | null
  dedup_key: string
}

export type AlertDeliveryRow = {
  alert_id: string
  source: string
  market_key: string
  dedup_key: string
  alert_day: string
  alert_code: string
  severity: StructuredAlertPayload["severity"]
  payload: StructuredAlertPayload
  status: "pending" | "delivered" | "exhausted"
  attempt_count: number
  max_attempts: number
  outcome_code: string | null
  delivered_via: string | null
  last_error: string | null
}

export type DurableAlertOutcome =
  | { durable: true; alert_id: string; enqueued: false; status: AlertDeliveryRow["status"] }
  | {
      durable: true
      alert_id: string
      enqueued: true
      status: AlertDeliveryRow["status"]
      outcome_code: string | null
      delivery: AlertDeliveryResult
    }

export type DurableDeps = {
  now?: () => Date
  env?: NodeJS.ProcessEnv
  deliver?: (alert: StructuredAlertPayload, deps?: DeliverAlertDeps) => Promise<AlertDeliveryResult>
  deliverDeps?: DeliverAlertDeps
  emit?: (payload: StructuredAlertPayload) => void
}

function positiveInt(raw: string | undefined, fallback: number): number {
  const n = raw === undefined ? NaN : Number(raw)
  return Number.isInteger(n) && n > 0 ? n : fallback
}

export function maxAttempts(env: NodeJS.ProcessEnv = process.env): number {
  return positiveInt(env[ALERT_MAX_ATTEMPTS_ENV_VAR], DEFAULT_MAX_ATTEMPTS)
}

/** Backoff wykładniczy: base * 2^(attempt-1), limit 1 h. */
export function backoffMs(attemptCount: number, env: NodeJS.ProcessEnv = process.env): number {
  const base = positiveInt(env[ALERT_RETRY_BASE_MS_ENV_VAR], DEFAULT_RETRY_BASE_MS)
  return Math.min(base * 2 ** Math.max(0, attemptCount - 1), 3_600_000)
}

export function alertDay(now: Date): string {
  return now.toISOString().slice(0, 10)
}

/** Deterministyczny identyfikator wiersza z klucza deduplikacji (ten sam klucz → ten sam id). */
export function alertIdOf(key: AlertKey, day: string): string {
  const marketKey = key.market_id ?? NO_MARKET_KEY
  return `alrt_${createHash("sha256").update(`${key.source}\u0000${marketKey}\u0000${key.dedup_key}\u0000${day}`).digest("hex").slice(0, 32)}`
}

export const ENQUEUE_ALERT_SQL = `
  INSERT INTO ${ALERT_DELIVERY_TABLE}
    (alert_id, source, market_key, dedup_key, alert_day, alert_code, severity, payload, max_attempts, next_attempt_at)
  VALUES ($1, $2, $3, $4, $5::date, $6, $7, $8::jsonb, $9, $10::timestamptz)
  ON CONFLICT DO NOTHING
  RETURNING alert_id`

/**
 * `ON CONFLICT DO NOTHING` BEZ celu: `alert_id` jest deterministyczny z klucza, więc
 * równoległy zapis tego samego klucza może trafić najpierw w PK, a nie w indeks
 * deduplikacji — oba konflikty oznaczają ten sam alarm (zmierzone testem PG: wyścig
 * z celem `(source, …)` dawał 23505 na `alert_delivery_pkey` i drugą wysyłkę).
 */
/** Zapis trwały PRZED wysłaniem. `enqueued: false` = klucz już zapisany (inny proces/przebieg). */
export async function enqueueAlert(
  client: AlertStoreClient,
  key: AlertKey,
  alert: StructuredAlertPayload,
  deps: DurableDeps = {}
): Promise<{ alert_id: string; enqueued: boolean }> {
  const now = (deps.now ?? (() => new Date()))()
  const day = alertDay(now)
  const alert_id = alertIdOf(key, day)
  const res = await client.query<{ alert_id: string }>(ENQUEUE_ALERT_SQL, [
    alert_id,
    key.source,
    key.market_id ?? NO_MARKET_KEY,
    key.dedup_key,
    day,
    alert.code,
    alert.severity,
    JSON.stringify(alert),
    maxAttempts(deps.env ?? process.env),
    now.toISOString(),
  ])
  return { alert_id, enqueued: res.rows.length > 0 }
}

const UPDATE_ATTEMPT_SQL = `
  UPDATE ${ALERT_DELIVERY_TABLE}
     SET status = $2, attempt_count = $3, next_attempt_at = $4::timestamptz, outcome_code = $5,
         delivered_via = $6, last_error = $7, attempts = attempts || $8::jsonb, updated_at = now()
   WHERE alert_id = $1 AND status = 'pending'`

/** Jedna próba wysyłki zapisanego wiersza; wynik ZAPISANY na wierszu. */
export async function attemptAlertRow(
  client: AlertStoreClient,
  row: Pick<AlertDeliveryRow, "alert_id" | "payload" | "attempt_count" | "max_attempts">,
  deps: DurableDeps = {}
): Promise<{ status: AlertDeliveryRow["status"]; outcome_code: string | null; delivery: AlertDeliveryResult }> {
  const env = deps.env ?? process.env
  const emit = deps.emit ?? emitStructuredAlert
  const deliver = deps.deliver ?? deliverAlert
  const now = (deps.now ?? (() => new Date()))()
  const delivery = await deliver(row.payload, deps.deliverDeps ?? { env, emit })
  const attemptCount = row.attempt_count + 1
  let status: AlertDeliveryRow["status"]
  let outcome: string | null = null
  let lastError: string | null = null
  let next = now
  if (delivery.status === "delivered") {
    status = "delivered"
    outcome = ALERT_OUTCOME_DELIVERED
  } else {
    lastError = sanitizeAttemptError(
      `${delivery.code}: ${delivery.attempts.map((a) => (a.ok ? a.channel : `${a.channel}=${a.error}`)).join(",")}`
    )
    if (attemptCount >= row.max_attempts) {
      status = "exhausted"
      outcome = `${ALERT_OUTCOME_EXHAUSTED}:${delivery.code}`
    } else {
      status = "pending"
      next = new Date(now.getTime() + backoffMs(attemptCount, env))
    }
  }
  await client.query(UPDATE_ATTEMPT_SQL, [
    row.alert_id,
    status,
    attemptCount,
    next.toISOString(),
    outcome,
    delivery.status === "delivered" ? delivery.delivered_via : null,
    lastError,
    JSON.stringify([{ at: now.toISOString(), attempt: attemptCount, status: delivery.status, attempts: delivery.attempts }]),
  ])
  if (status === "exhausted") {
    emit({
      severity: "ERROR",
      code: ALERT_CODE_DELIVERY_EXHAUSTED,
      message: `Alarm ${row.payload.code} niedostarczony po ${attemptCount} probach (${row.alert_id})`,
      context: { alert_id: row.alert_id, alert_code: row.payload.code, attempt_count: attemptCount, outcome_code: outcome },
    })
  }
  return { status, outcome_code: outcome, delivery }
}

/** Zapis trwały, potem pierwsza próba. Przegrany wyścig klucza nie wysyła. */
export async function deliverAlertDurably(
  client: AlertStoreClient,
  key: AlertKey,
  alert: StructuredAlertPayload,
  deps: DurableDeps = {}
): Promise<DurableAlertOutcome> {
  const { alert_id, enqueued } = await enqueueAlert(client, key, alert, deps)
  if (!enqueued) {
    const existing = await client.query<{ status: AlertDeliveryRow["status"] }>(
      `SELECT status FROM ${ALERT_DELIVERY_TABLE} WHERE alert_id = $1`,
      [alert_id]
    )
    return { durable: true, alert_id, enqueued: false, status: existing.rows[0]?.status ?? "pending" }
  }
  const r = await attemptAlertRow(
    client,
    { alert_id, payload: alert, attempt_count: 0, max_attempts: maxAttempts(deps.env ?? process.env) },
    deps
  )
  return { durable: true, alert_id, enqueued: true, ...r }
}

export const SELECT_DUE_SQL = `
  SELECT alert_id, payload, attempt_count, max_attempts
    FROM ${ALERT_DELIVERY_TABLE}
   WHERE status = 'pending' AND next_attempt_at <= $1::timestamptz
   ORDER BY next_attempt_at
   LIMIT $2
   FOR UPDATE SKIP LOCKED`

export type AlertRetryRunResult = {
  picked: number
  delivered: number
  exhausted: number
  still_pending: number
  rows: Array<{ alert_id: string; status: AlertDeliveryRow["status"]; outcome_code: string | null }>
}

/** Job ponowień (KU-72.3): wiersze `pending` po terminie → kolejna próba. */
export async function runAlertDeliveryRetry(
  client: AlertStoreClient,
  deps: DurableDeps & { limit?: number } = {}
): Promise<AlertRetryRunResult> {
  const now = (deps.now ?? (() => new Date()))()
  // Blokada wierszy (`FOR UPDATE SKIP LOCKED`) trzyma się do COMMIT: dwa równoległe
  // przebiegi joba nie biorą tego samego wiersza.
  await client.query("BEGIN")
  try {
    const out = await retryDueRows(client, now, deps)
    await client.query("COMMIT")
    return out
  } catch (err) {
    await client.query("ROLLBACK").catch(() => undefined)
    throw err
  }
}

async function retryDueRows(
  client: AlertStoreClient,
  now: Date,
  deps: DurableDeps & { limit?: number }
): Promise<AlertRetryRunResult> {
  const due = await client.query<{
    alert_id: string
    payload: StructuredAlertPayload | string
    attempt_count: number
    max_attempts: number
  }>(SELECT_DUE_SQL, [now.toISOString(), deps.limit ?? 100])
  const out: AlertRetryRunResult = { picked: due.rows.length, delivered: 0, exhausted: 0, still_pending: 0, rows: [] }
  for (const r of due.rows) {
    const payload = typeof r.payload === "string" ? (JSON.parse(r.payload) as StructuredAlertPayload) : r.payload
    const res = await attemptAlertRow(
      client,
      { alert_id: r.alert_id, payload, attempt_count: Number(r.attempt_count), max_attempts: Number(r.max_attempts) },
      deps
    )
    if (res.status === "delivered") out.delivered += 1
    else if (res.status === "exhausted") out.exhausted += 1
    else out.still_pending += 1
    out.rows.push({ alert_id: r.alert_id, status: res.status, outcome_code: res.outcome_code })
  }
  return out
}

export type DurableStoreHandle = { client: AlertStoreClient; release: () => void }
export type DurableStoreResolver = () => Promise<DurableStoreHandle | null>

/**
 * Funkcja `deliver` dla producentów (podpis zgodny z `deliverAlert`): zapis
 * trwały przed wysłaniem, gdy magazyn jest dostępny; inaczej NAZWANY alarm
 * `ALERT_DURABLE_STORE_UNAVAILABLE` i wysyłka bezpośrednia (nigdy cisza).
 * Wiersz przegranego wyścigu klucza zwraca wynik `delivered` z `deduplicated`
 * bez ponownej wysyłki — dostarczenie należy do wiersza już zapisanego.
 */
export function makeDurableDeliver(
  resolveStore: DurableStoreResolver,
  keyOf: (alert: StructuredAlertPayload) => AlertKey,
  deps: DurableDeps = {}
): (alert: StructuredAlertPayload, deliverDeps?: DeliverAlertDeps) => Promise<AlertDeliveryResult> {
  return async (alert, deliverDeps) => {
    const emit = deps.emit ?? deliverDeps?.emit ?? emitStructuredAlert
    const direct = deps.deliver ?? deliverAlert
    let handle: DurableStoreHandle | null = null
    try {
      handle = await resolveStore()
      if (!handle) throw new Error("store_unresolved")
      const outcome = await deliverAlertDurably(handle.client, keyOf(alert), alert, {
        ...deps,
        deliverDeps: deliverDeps ?? deps.deliverDeps,
        emit,
      })
      if (!outcome.enqueued) {
        return {
          status: "failed",
          code: ALERT_CODE_CHANNEL_ALL_FAILED,
          attempts: [],
          deduplicated: { alert_id: outcome.alert_id, row_status: outcome.status },
        } as unknown as AlertDeliveryResult
      }
      return { ...outcome.delivery, durable: { alert_id: outcome.alert_id, row_status: outcome.status } } as unknown as AlertDeliveryResult
    } catch (err) {
      emit({
        severity: "ERROR",
        code: ALERT_CODE_DURABLE_STORE_UNAVAILABLE,
        message: `Alarm ${alert.code} bez trwalego wiersza (${sanitizeAttemptError(err instanceof Error ? err.message : String(err))}); wysylka bezposrednia`,
        context: { alert_code: alert.code },
      })
      return direct(alert, deliverDeps)
    } finally {
      handle?.release()
    }
  }
}

/**
 * Klucz deduplikacji z payloadu producenta: wiersz kompensacji (`failure_id`),
 * populacja (`population_type`) albo kod + powód porażki przebiegu.
 */
export function alertKeyFromPayload(source: string, alert: StructuredAlertPayload): AlertKey {
  const ctx = (alert.context ?? {}) as Record<string, unknown>
  const str = (v: unknown) => (typeof v === "string" && v.trim() !== "" ? v : null)
  const market = str(ctx.market_id)
  const subject = str(ctx.failure_id) ?? str(ctx.population_type) ?? str(ctx.reason) ?? "run"
  return { source, market_id: market, dedup_key: `${alert.code}:${subject}` }
}
