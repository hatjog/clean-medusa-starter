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
 * ERROR `ALERT_DURABLE_STORE_UNAVAILABLE` i NIE wysyła (fail-closed, fix r1):
 * alarm bez trwałego wiersza nie ma kto ponowić, więc wysyłka „na ślepo” udaje
 * spełnienie AD-72. Wyjątek (fix r2): alarm o awarii przebiegu/magazynu jest
 * wysyłany kanałem bez wiersza, jawnie oznaczony (`durable: false`).
 *
 * Fix r1 (wyścig producent–job): wiersz jest zapisany z `next_attempt_at =
 * now + lease` (`GP_ALERT_CLAIM_LEASE_MS`, domyślnie 5 min > suma timeoutów
 * kanałów), więc job ponowień NIE bierze wiersza w trakcie pierwszej próby
 * producenta; zapis wyniku jest warunkowy na `attempt_count` (kto przegrał,
 * nie nadpisuje licznika). Proces, który padł po INSERT, zostawia wiersz
 * należny po upływie dzierżawy — job go podejmie.
 */
import { createHash } from "crypto"

import {
  ALERT_CHANNEL_KINDS,
  ALERT_CHANNEL_TIMEOUT_ENV_VAR,
  deliverAlert,
  sanitizeAttemptError,
  type AlertDeliveryResult,
  type DeliverAlertDeps,
} from "./alert-channel"
import { confirmAlertReceipt, type AlertReceiptVerdict } from "./alert-channel-receipt"
import { emitStructuredAlert, type StructuredAlertPayload } from "./alert-emit"

export const ALERT_DELIVERY_TABLE = "alert_delivery" as const
export const ALERT_CODE_DELIVERY_EXHAUSTED = "ALERT_DELIVERY_EXHAUSTED" as const
export const ALERT_CODE_DURABLE_STORE_UNAVAILABLE = "ALERT_DURABLE_STORE_UNAVAILABLE" as const
/** Wysyłka wykonana, ale zapis jej wyniku na wierszu się nie udał (bez ponownej wysyłki). */
export const ALERT_CODE_DURABLE_RECORD_FAILED = "ALERT_DURABLE_RECORD_FAILED" as const
export const ALERT_CLAIM_LEASE_MS_ENV_VAR = "GP_ALERT_CLAIM_LEASE_MS" as const
export const DEFAULT_CLAIM_LEASE_MS = 300_000
export const ALERT_OUTCOME_DELIVERED = "DELIVERED" as const
export const ALERT_OUTCOME_EXHAUSTED = "EXHAUSTED" as const
/**
 * Story 8.2 fix r2 (R-2, AD-72): nadawca przyjął (2xx), ale odbiór NIE został odczytany
 * z odbiornika. Wiersz nie jest ponawiany (bez podwójnej wysyłki), `delivered_via`
 * zostaje NULL — kanał jest zapisywany WYŁĄCZNIE z odczytu odbiorcy.
 */
export const ALERT_OUTCOME_SENDER_ACCEPTED_UNCONFIRMED = "SENDER_ACCEPTED_UNCONFIRMED" as const
export const ALERT_CODE_RECEIPT_UNCONFIRMED = "ALERT_RECEIPT_UNCONFIRMED" as const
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
  /**
   * Story 8.2 fix r2 (R-2): werdykt odbioru po 2xx nadawcy. Domyślnie
   * `confirmAlertReceipt` (odczyt z odbiornika, korelacja po `alert_id`).
   */
  confirmReceipt?: (alertId: string, delivery: AlertDeliveryResult) => Promise<AlertReceiptVerdict>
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

/** Margines dzierżawy ponad najgorszy czas pierwszej próby (wszystkie kanały po timeoucie). */
export const CLAIM_LEASE_MARGIN_MS = 30_000

/**
 * Dolna granica dzierżawy (fix r2): pierwsza próba producenta trwa najwyżej
 * `timeout kanału × liczba kanałów`; krótsza dzierżawa pozwoliłaby jobowi ponowień
 * wziąć wiersz W TRAKCIE tej próby (równoległa, podwójna wysyłka).
 */
export function minClaimLeaseMs(env: NodeJS.ProcessEnv = process.env): number {
  const timeout = positiveInt(env[ALERT_CHANNEL_TIMEOUT_ENV_VAR], 5000)
  return timeout * ALERT_CHANNEL_KINDS.length + CLAIM_LEASE_MARGIN_MS
}

/**
 * Dzierżawa pierwszej próby: do jej końca wiersz nie jest należny dla joba ponowień.
 * Fix r2: wartość z env mniejsza niż `minClaimLeaseMs` jest podnoszona do tej granicy
 * (konfiguracja nie może otworzyć okna równoległej wysyłki).
 */
export function claimLeaseMs(env: NodeJS.ProcessEnv = process.env): number {
  return Math.max(positiveInt(env[ALERT_CLAIM_LEASE_MS_ENV_VAR], DEFAULT_CLAIM_LEASE_MS), minClaimLeaseMs(env))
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
    // fix r1: wiersz należny dla joba dopiero po dzierżawie pierwszej próby producenta.
    new Date(now.getTime() + claimLeaseMs(deps.env ?? process.env)).toISOString(),
  ])
  return { alert_id, enqueued: res.rows.length > 0 }
}

const UPDATE_ATTEMPT_SQL = `
  UPDATE ${ALERT_DELIVERY_TABLE}
     SET status = $2, attempt_count = $3, next_attempt_at = $4::timestamptz, outcome_code = $5,
         delivered_via = $6, last_error = $7, attempts = attempts || $8::jsonb, updated_at = now()
   WHERE alert_id = $1 AND status = 'pending' AND attempt_count = $9`

/** Jedna próba wysyłki zapisanego wiersza; wynik ZAPISANY na wierszu. */
export async function attemptAlertRow(
  client: AlertStoreClient,
  row: Pick<AlertDeliveryRow, "alert_id" | "payload" | "attempt_count" | "max_attempts">,
  deps: DurableDeps = {}
): Promise<{
  status: AlertDeliveryRow["status"]
  outcome_code: string | null
  delivery: AlertDeliveryResult
  /** fix r1: zapis wyniku nieudany (wysyłka już się odbyła — bez ponownej wysyłki). */
  record_failed?: true
  /** fix r1: wiersz zmienił się w międzyczasie (inna próba zapisała wynik pierwsza). */
  superseded?: true
  /** Story 8.2 fix r2 (R-2): werdykt odczytu odbiorcy (tylko po 2xx nadawcy). */
  receipt?: AlertReceiptVerdict
}> {
  const env = deps.env ?? process.env
  const emit = deps.emit ?? emitStructuredAlert
  const deliver = deps.deliver ?? deliverAlert
  const now = (deps.now ?? (() => new Date()))()
  // Story 8.2 (AD-72): id wiersza idzie do odbiornika — odbiór koreluje się po `alert_id`.
  const delivery = await deliver(row.payload, { ...(deps.deliverDeps ?? { env, emit }), correlation_id: row.alert_id })
  const attemptCount = row.attempt_count + 1
  let status: AlertDeliveryRow["status"]
  let outcome: string | null = null
  let lastError: string | null = null
  let next = now
  let receipt: AlertReceiptVerdict | undefined
  let confirmedVia: string | null = null
  if (delivery.status === "delivered") {
    // fix r2 (R-2): 2xx nadawcy nie jest dowodem — `delivered_via` tylko z odczytu odbiorcy.
    const confirm = deps.confirmReceipt ?? ((id: string, d: AlertDeliveryResult) => confirmAlertReceipt(id, d, { env }))
    try {
      receipt = await confirm(row.alert_id, delivery)
    } catch (err) {
      receipt = {
        verdict: "FAIL",
        alert_id: row.alert_id,
        delivered_via: "",
        error_code: "ALERT_RECEIPT_MALFORMED",
        detail: sanitizeAttemptError(err instanceof Error ? err.message : String(err)),
      }
    }
    status = "delivered"
    if (receipt.verdict === "PASS") {
      outcome = ALERT_OUTCOME_DELIVERED
      confirmedVia = receipt.delivered_via
    } else {
      const why = receipt.verdict === "FAIL" ? receipt.error_code : receipt.reason
      outcome = `${ALERT_OUTCOME_SENDER_ACCEPTED_UNCONFIRMED}:${why}`
      emit({
        severity: receipt.verdict === "FAIL" ? "ERROR" : "WARN",
        code: ALERT_CODE_RECEIPT_UNCONFIRMED,
        message: `Alarm ${row.payload.code}: nadawca ${delivery.delivered_via} przyjal, odbior nie odczytany z odbiornika (${why})`,
        context: { alert_id: row.alert_id, alert_code: row.payload.code, sender_channel: delivery.delivered_via, receipt_verdict: receipt.verdict, reason: why },
      })
    }
  } else {
    const failCode = delivery.status === "failed" ? delivery.code : "ALERT_UNEXPECTED_DEDUPLICATED"
    lastError = sanitizeAttemptError(
      `${failCode}: ${delivery.attempts.map((a) => (a.ok ? a.channel : `${a.channel}=${a.error}`)).join(",")}`
    )
    if (attemptCount >= row.max_attempts) {
      status = "exhausted"
      outcome = `${ALERT_OUTCOME_EXHAUSTED}:${failCode}`
    } else {
      status = "pending"
      next = new Date(now.getTime() + backoffMs(attemptCount, env))
    }
  }
  let written: { rowCount?: number | null }
  try {
    written = await client.query(UPDATE_ATTEMPT_SQL, [
      row.alert_id,
      status,
      attemptCount,
      next.toISOString(),
      outcome,
      confirmedVia,
      lastError,
      JSON.stringify([
        {
          at: now.toISOString(),
          attempt: attemptCount,
          status: delivery.status,
          attempts: delivery.attempts,
          ...(receipt ? { receipt_verdict: receipt.verdict, ...(receipt.verdict === "PASS" ? { receiver_ref: receipt.receipt.receiver_ref } : {}) } : {}),
        },
      ]),
      row.attempt_count,
    ])
  } catch (err) {
    // fix r1: wysyłka JUŻ się odbyła — nie wysyłamy drugi raz; nazwany ERROR zamiast
    // mylącego STORE_UNAVAILABLE. Wiersz zostaje `pending` i job podejmie go po dzierżawie.
    emit({
      severity: "ERROR",
      code: ALERT_CODE_DURABLE_RECORD_FAILED,
      message: `Alarm ${row.payload.code}: wynik proby ${attemptCount} niezapisany (${sanitizeAttemptError(err instanceof Error ? err.message : String(err))})`,
      context: { alert_id: row.alert_id, alert_code: row.payload.code, attempt_count: attemptCount, delivery_status: delivery.status },
    })
    return { status: "pending", outcome_code: null, delivery, record_failed: true, ...(receipt ? { receipt } : {}) }
  }
  if (written.rowCount === 0) return { status, outcome_code: outcome, delivery, superseded: true, ...(receipt ? { receipt } : {}) }
  if (status === "exhausted") {
    emit({
      severity: "ERROR",
      code: ALERT_CODE_DELIVERY_EXHAUSTED,
      message: `Alarm ${row.payload.code} niedostarczony po ${attemptCount} probach (${row.alert_id})`,
      context: { alert_id: row.alert_id, alert_code: row.payload.code, attempt_count: attemptCount, outcome_code: outcome },
    })
  }
  return { status, outcome_code: outcome, delivery, ...(receipt ? { receipt } : {}) }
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
  /**
   * Fix r2: zapis wyniku próby nie powiódł się — przebieg PRZERWANY przed kolejnymi
   * wierszami (w PG transakcja jest już przerwana, więc dalsze wysyłki byłyby bez zapisu).
   */
  aborted?: { code: typeof ALERT_CODE_DURABLE_RECORD_FAILED; alert_id: string; not_attempted: number }
}

/** Job ponowień (KU-72.3): wiersze `pending` po terminie → kolejna próba. */
export async function runAlertDeliveryRetry(
  client: AlertStoreClient,
  deps: DurableDeps & { limit?: number } = {}
): Promise<AlertRetryRunResult> {
  const now = (deps.now ?? (() => new Date()))()
  // Blokada wierszy (`FOR UPDATE SKIP LOCKED`) trzyma się do COMMIT: dwa równoległe
  // przebiegi joba nie biorą tego samego wiersza; zapis producenta (warunkowy na
  // `attempt_count`) czeka na blokadę i po niej nie nadpisuje wyniku joba.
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
    if (res.record_failed) {
      out.aborted = {
        code: ALERT_CODE_DURABLE_RECORD_FAILED,
        alert_id: r.alert_id,
        not_attempted: due.rows.length - out.rows.length,
      }
      break
    }
  }
  return out
}

export type DurableStoreHandle = { client: AlertStoreClient; release: () => void }
export type DurableStoreResolver = () => Promise<DurableStoreHandle | null>

/**
 * Funkcja `deliver` dla producentów (podpis zgodny z `deliverAlert`): zapis
 * trwały PRZED wysłaniem. Fix r1:
 *  - brak magazynu / nieudany INSERT = nazwany ERROR `ALERT_DURABLE_STORE_UNAVAILABLE`
 *    (z treścią alarmu w kontekście) i wynik `failed` z tym kodem — BEZ wysyłki
 *    bezpośredniej (fail-closed: alarm bez wiersza nie ma ponowień);
 *  - fix r2: WYJĄTEK — alarm przebiegu/magazynu (`isRunOrStoreAlarm`) idzie kanałem
 *    bez wiersza, z oznaczeniem `durable: false` + `direct_send_reason`;
 *  - klucz już zapisany (przegrany wyścig / kolejny przebieg dnia) = wynik
 *    `deduplicated` z `row_status` — nie `failed`/`ALERT_CHANNEL_ALL_FAILED`,
 *    bo kanał nie zawiódł; dostarczenie należy do zapisanego wiersza.
 */
/** Oznaczenie wysyłki bez trwałego wiersza (wyłącznie alarm przebiegu/magazynu). */
export const DIRECT_SEND_REASON = "store_unavailable_run_alarm" as const

/**
 * Alarm o awarii samego przebiegu (`*_RUN_FAILED`) albo magazynu alarmów
 * (`ALERT_DURABLE_STORE_UNAVAILABLE`). Tylko on może być wysłany bez trwałego wiersza.
 */
export function isRunOrStoreAlarm(alert: StructuredAlertPayload): boolean {
  return alert.code.endsWith("_RUN_FAILED") || alert.code === ALERT_CODE_DURABLE_STORE_UNAVAILABLE
}

export function makeDurableDeliver(
  resolveStore: DurableStoreResolver,
  keyOf: (alert: StructuredAlertPayload) => AlertKey,
  deps: DurableDeps & { isRunAlarm?: (alert: StructuredAlertPayload) => boolean } = {}
): (alert: StructuredAlertPayload, deliverDeps?: DeliverAlertDeps) => Promise<AlertDeliveryResult> {
  return async (alert, deliverDeps) => {
    const emit = deps.emit ?? deliverDeps?.emit ?? emitStructuredAlert
    const durableDeps: DurableDeps = { ...deps, deliverDeps: deliverDeps ?? deps.deliverDeps, emit }
    let handle: DurableStoreHandle | null = null
    let key: AlertKey
    try {
      let enq: { alert_id: string; enqueued: boolean }
      try {
        handle = await resolveStore()
        if (!handle) throw new Error("store_unresolved")
        key = keyOf(alert)
        enq = await enqueueAlert(handle.client, key, alert, durableDeps)
      } catch (err) {
        const runAlarm = (deps.isRunAlarm ?? isRunOrStoreAlarm)(alert)
        emit({
          severity: "ERROR",
          code: ALERT_CODE_DURABLE_STORE_UNAVAILABLE,
          message: runAlarm
            ? `Alarm przebiegu ${alert.code} bez trwalego wiersza (${sanitizeAttemptError(err instanceof Error ? err.message : String(err))}); wysylka kanalem BEZ wiersza (alarm o awarii przebiegu/magazynu)`
            : `Alarm ${alert.code} bez trwalego wiersza (${sanitizeAttemptError(err instanceof Error ? err.message : String(err))}); NIE wyslany (fail-closed)`,
          context: {
            alert_code: alert.code,
            alert_severity: alert.severity,
            alert_message: alert.message,
            alert_context: alert.context ?? null,
            direct_send: runAlarm,
          },
        })
        if (!runAlarm) return { status: "failed", code: ALERT_CODE_DURABLE_STORE_UNAVAILABLE, attempts: [] }
        // Fix r2 (regresja 4.3 R3): alarm o awarii SAMEGO przebiegu albo magazynu musi
        // dotrzeć do kanału — magazyn jest właśnie tym, co zawiodło, więc jego brak nie
        // może uciszyć alarmu. Wysyłka jest jawnie oznaczona `durable: false`.
        const deliver = deps.deliver ?? deliverAlert
        const direct = await deliver(alert, durableDeps.deliverDeps ?? { env: deps.env ?? process.env, emit })
        return { ...direct, durable: false, direct_send_reason: DIRECT_SEND_REASON } as unknown as AlertDeliveryResult
      }
      if (!enq.enqueued) {
        const existing = await handle.client
          .query<{ status: AlertDeliveryRow["status"] }>(`SELECT status FROM ${ALERT_DELIVERY_TABLE} WHERE alert_id = $1`, [enq.alert_id])
          .catch(() => ({ rows: [] as Array<{ status: AlertDeliveryRow["status"] }> }))
        return { status: "deduplicated", alert_id: enq.alert_id, row_status: existing.rows[0]?.status ?? "pending", attempts: [] }
      }
      const r = await attemptAlertRow(
        handle.client,
        { alert_id: enq.alert_id, payload: alert, attempt_count: 0, max_attempts: maxAttempts(deps.env ?? process.env) },
        durableDeps
      )
      // fix r2 (R-2/R-6): wynik niesie werdykt odbioru — `delivered_via` per populacja
      // czyta kanał potwierdzony odczytem odbiorcy, nie 2xx nadawcy.
      return {
        ...r.delivery,
        durable: { alert_id: enq.alert_id, dedup_key: key.dedup_key, row_status: r.status, outcome_code: r.outcome_code },
        ...(r.receipt ? { receipt: r.receipt } : {}),
      } as unknown as AlertDeliveryResult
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
