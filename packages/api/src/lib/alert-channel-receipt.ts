/**
 * alert-channel-receipt.ts — v1.17.0 Story 8.2 (FR-28 T1, AD-72, DW-15-345).
 *
 * Odczyt ODBIORU alarmu z odbiornika. `deliverAlert` (`alert-channel.ts`) mierzy
 * tylko odpowiedź nadawcy (2xx); AD-72 wymaga, żeby dowodem był odbiór odczytany
 * po stronie odbiorcy i skorelowany z id alarmu. Ten moduł daje werdykt:
 *
 *  - `PASS`  — odczyt odbiorcy skorelowany z `alert_id`, `delivered_via` niepuste;
 *  - `FAIL`  — puste `delivered_via` i NAZWANY kod błędu odbiornika (KU-72.1:
 *              zły DSN/URL, odbiornik odrzuca, brak odbioru mimo 2xx nadawcy);
 *  - `NEEDS-LIVE-RUN` — brak zasobu Z-5 w env procesu albo 401/403 odbiornika
 *              (brak poświadczeń, nie dowód) — z surowym wyjściem i datą; nigdy PASS.
 *
 * Konfiguracja odczytu (env procesu, nigdy repo; NFR-10):
 *  - `GP_ALERT_SENTRY_API_TOKEN` + `GP_ALERT_SENTRY_ORG` + `GP_ALERT_SENTRY_API_URL`
 *    — odczyt zdarzenia przez web API Sentry (`<api>/api/0/projects/<org>/<project>/events/<event_id>/`);
 *    fix r2 (R-3): baza API jest OSOBNA od DSN — host DSN w Sentry SaaS to ingest
 *    bez web API, a token Bearer nie może jechać na host ingest;
 *  - ponawianie odczytu (fix r2, R-3): `GP_ALERT_RECEIPT_READ_ATTEMPTS` (domyślnie 3)
 *    × `GP_ALERT_RECEIPT_READ_DELAY_MS` (domyślnie 2000) — odbiornik przetwarza
 *    zdarzenie asynchronicznie, więc brak odbioru tuż po 2xx nie jest jeszcze FAIL;
 *  - `GP_ALERT_WEBHOOK_RECEIPT_URL` — log ujścia webhooka (GET `?alert_id=<id>`,
 *    odpowiedź JSON `{ entries: [{ id, alert_id }] }` albo tablica wpisów).
 *
 * Funkcje nie rzucają; DSN/URL/token nie trafiają do wyniku (sanitizacja).
 */
import {
  ALERT_CHANNEL_TIMEOUT_ENV_VAR,
  ALERT_CHANNELS_ENV_VAR,
  ALERT_SENTRY_DSN_ENV_VAR,
  ALERT_WEBHOOK_URL_ENV_VAR,
  AlertChannelConfigError,
  parseSentryDsn,
  sanitizeAttemptError,
  sentryEventIdFor,
  type AlertChannelKind,
  type AlertDeliveryResult,
} from "./alert-channel"

export const ALERT_SENTRY_API_TOKEN_ENV_VAR = "GP_ALERT_SENTRY_API_TOKEN" as const
export const ALERT_SENTRY_ORG_ENV_VAR = "GP_ALERT_SENTRY_ORG" as const
export const ALERT_WEBHOOK_RECEIPT_URL_ENV_VAR = "GP_ALERT_WEBHOOK_RECEIPT_URL" as const
export const ALERT_SENTRY_API_URL_ENV_VAR = "GP_ALERT_SENTRY_API_URL" as const
export const ALERT_RECEIPT_READ_ATTEMPTS_ENV_VAR = "GP_ALERT_RECEIPT_READ_ATTEMPTS" as const
export const ALERT_RECEIPT_READ_DELAY_MS_ENV_VAR = "GP_ALERT_RECEIPT_READ_DELAY_MS" as const
export const DEFAULT_RECEIPT_READ_ATTEMPTS = 3
export const DEFAULT_RECEIPT_READ_DELAY_MS = 2000

export const RECEIPT_MALFORMED = "ALERT_RECEIPT_MALFORMED" as const
/** Nazwane kody błędu odbiornika (KU-72.1) i braku odbioru. */
export const RECEIVER_INVALID = "ALERT_RECEIVER_INVALID" as const
export const RECEIVER_REJECTED = "ALERT_RECEIVER_REJECTED" as const
export const RECEIVER_UNREACHABLE = "ALERT_RECEIVER_UNREACHABLE" as const
export const RECEIPT_NOT_FOUND = "ALERT_RECEIPT_NOT_FOUND" as const
export const RECEIPT_UNCORRELATED = "ALERT_RECEIPT_UNCORRELATED" as const
export const RECEIPT_READER_NOT_CONFIGURED = "ALERT_RECEIPT_READER_NOT_CONFIGURED" as const
export const Z5_MISSING = "Z5_MISSING" as const
export const RECEIVER_UNAUTHORIZED = "RECEIVER_UNAUTHORIZED" as const

export type ReceiptFetch = (
  url: string,
  init: { method: string; headers: Record<string, string>; signal?: AbortSignal }
) => Promise<{ status: number; json: () => Promise<unknown> }>

export type AlertReceipt = {
  channel: AlertChannelKind
  alert_id: string
  /** id zdarzenia Sentry albo id wpisu logu ujścia webhooka. */
  receiver_ref: string
  /** Wszystkie wpisy ujścia dla tego alarmu; odczyt nie ukrywa duplikatów KU-72.4. */
  receiver_refs?: string[]
  read_at: string
}

export type AlertReceiptVerdict =
  | { verdict: "PASS"; alert_id: string; delivered_via: AlertChannelKind; receipt: AlertReceipt }
  | { verdict: "FAIL"; alert_id: string; delivered_via: ""; error_code: string; detail: string }
  | { verdict: "NEEDS-LIVE-RUN"; alert_id: string; delivered_via: ""; reason: string; raw: string[]; probed_at: string }

export type ReceiptDeps = {
  env?: NodeJS.ProcessEnv
  fetch?: ReceiptFetch
  now?: () => Date
  /** Wstrzykiwany sen między odczytami (testy); domyślnie setTimeout. */
  sleep?: (ms: number) => Promise<void>
}

function declaredChannels(env: NodeJS.ProcessEnv): string[] {
  return (env[ALERT_CHANNELS_ENV_VAR] ?? "")
    .split(",")
    .map((c) => c.trim().toLowerCase())
    .filter((c) => c.length > 0)
}

/**
 * URI bez sekretów (NFR-10, fix r2 R-1): wyłącznie schemat + host. Ścieżka i query
 * webhooka niosą token (Slack `/services/T/B/<token>`, Discord `/api/webhooks/<id>/<token>`),
 * userinfo — hasło; żadne z nich nie trafia do evidence.
 */
export function redactUri(raw: string): string {
  try {
    const u = new URL(raw)
    return `${u.protocol}//${u.hostname}${u.port ? `:${u.port}` : ""}`
  } catch {
    return "<invalid-uri>"
  }
}

/**
 * AC1 — sonda braku Z-5: czy env procesu ma DSN/URL kanału i odczyt odbiorcy.
 * Brak czegokolwiek = NEEDS-LIVE-RUN z surowymi liniami i datą (nigdy PASS).
 */
export function probeZ5(deps: ReceiptDeps = {}): { status: "READY" | "NEEDS-LIVE-RUN"; raw: string[]; probed_at: string } {
  const env = deps.env ?? process.env
  const probed_at = (deps.now ?? (() => new Date()))().toISOString()
  const raw: string[] = [`probed_at=${probed_at}`]
  const channels = declaredChannels(env)
  raw.push(`${ALERT_CHANNELS_ENV_VAR}=${channels.length ? channels.join(",") : "<unset>"}`)
  const have = (k: string) => typeof env[k] === "string" && env[k]!.trim() !== ""
  let ready = channels.length > 0
  for (const [k, needed] of [
    [ALERT_SENTRY_DSN_ENV_VAR, channels.includes("sentry")],
    [ALERT_SENTRY_API_TOKEN_ENV_VAR, channels.includes("sentry")],
    [ALERT_SENTRY_ORG_ENV_VAR, channels.includes("sentry")],
    [ALERT_SENTRY_API_URL_ENV_VAR, channels.includes("sentry")],
    [ALERT_WEBHOOK_URL_ENV_VAR, channels.includes("webhook")],
    [ALERT_WEBHOOK_RECEIPT_URL_ENV_VAR, channels.includes("webhook")],
  ] as Array<[string, boolean]>) {
    const present = have(k)
    raw.push(`${k}=${present ? (k.endsWith("_TOKEN") ? "<set>" : redactUri(env[k]!)) : "<unset>"}${needed ? "" : " (not required)"}`)
    if (needed && !present) ready = false
  }
  raw.push(`result=${ready ? "READY" : "NEEDS-LIVE-RUN"}`)
  return { status: ready ? "READY" : "NEEDS-LIVE-RUN", raw, probed_at }
}

function attemptError(delivery: AlertDeliveryResult): string {
  return delivery.attempts
    .filter((a) => !a.ok)
    .map((a) => `${a.channel}=${(a as { error: string }).error}`)
    .join(",")
}

function isUnauthorized(errors: string): boolean {
  return /http_status_(401|403)\b/.test(errors)
}

type ReadResult =
  | { ok: true; receipt: AlertReceipt }
  | { ok: false; unauthorized: boolean; code: string; detail: string }

function positiveInt(raw: string | undefined, fallback: number): number {
  const n = raw === undefined ? NaN : Number(raw)
  return Number.isInteger(n) && n > 0 ? n : fallback
}

/**
 * Odczyt odbioru z odbiornika danego kanału, z ograniczonym ponawianiem (fix r2 R-3):
 * ponawiany jest WYŁĄCZNIE brak odbioru (`ALERT_RECEIPT_NOT_FOUND`) — odbiornik
 * przetwarza zdarzenie asynchronicznie. Nie rzuca (fix r2 R-5).
 */
export async function readReceipt(
  channel: AlertChannelKind,
  alertId: string,
  deps: ReceiptDeps = {}
): Promise<ReadResult> {
  const env = deps.env ?? process.env
  const attempts = positiveInt(env[ALERT_RECEIPT_READ_ATTEMPTS_ENV_VAR], DEFAULT_RECEIPT_READ_ATTEMPTS)
  const delay = positiveInt(env[ALERT_RECEIPT_READ_DELAY_MS_ENV_VAR], DEFAULT_RECEIPT_READ_DELAY_MS)
  const sleep = deps.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)))
  let last: ReadResult = { ok: false, unauthorized: false, code: RECEIPT_NOT_FOUND, detail: "no read" }
  for (let i = 0; i < attempts; i += 1) {
    if (i > 0) await sleep(delay)
    try {
      last = await readReceiptOnce(channel, alertId, deps)
    } catch (err) {
      last = { ok: false, unauthorized: false, code: RECEIPT_MALFORMED, detail: sanitizeAttemptError(String((err as Error)?.message ?? err)) }
    }
    if (last.ok || last.code !== RECEIPT_NOT_FOUND) return last
  }
  return { ...last, detail: `${last.detail} (after ${attempts} reads)` } as ReadResult
}

async function readReceiptOnce(
  channel: AlertChannelKind,
  alertId: string,
  deps: ReceiptDeps = {}
): Promise<
  | { ok: true; receipt: AlertReceipt }
  | { ok: false; unauthorized: boolean; code: string; detail: string }
> {
  const env = deps.env ?? process.env
  const fetchImpl = deps.fetch ?? (globalThis.fetch as unknown as ReceiptFetch)
  const read_at = (deps.now ?? (() => new Date()))().toISOString()
  let url: string
  let headers: Record<string, string> = {}
  if (channel === "sentry") {
    const token = env[ALERT_SENTRY_API_TOKEN_ENV_VAR]?.trim()
    const org = env[ALERT_SENTRY_ORG_ENV_VAR]?.trim()
    const dsn = env[ALERT_SENTRY_DSN_ENV_VAR]?.trim()
    const apiRaw = env[ALERT_SENTRY_API_URL_ENV_VAR]?.trim()
    if (!token || !org || !dsn || !apiRaw) {
      return { ok: false, unauthorized: true, code: RECEIPT_READER_NOT_CONFIGURED, detail: "sentry api token/org/dsn/api_url unset" }
    }
    let parsed: URL
    let api: URL
    try {
      parseSentryDsn(dsn)
      parsed = new URL(dsn)
    } catch (err) {
      return { ok: false, unauthorized: false, code: RECEIVER_INVALID, detail: sanitizeAttemptError(String((err as Error).message)) }
    }
    try {
      api = new URL(apiRaw)
    } catch {
      return { ok: false, unauthorized: false, code: RECEIVER_INVALID, detail: `${ALERT_SENTRY_API_URL_ENV_VAR} is not a valid URL` }
    }
    const project = parsed.pathname.replace(/^\/+|\/+$/g, "")
    url = `${api.protocol}//${api.host}/api/0/projects/${encodeURIComponent(org)}/${encodeURIComponent(project)}/events/${sentryEventIdFor(alertId)}/`
    headers = { authorization: `Bearer ${token}` }
  } else {
    const base = env[ALERT_WEBHOOK_RECEIPT_URL_ENV_VAR]?.trim()
    if (!base) {
      return { ok: false, unauthorized: true, code: RECEIPT_READER_NOT_CONFIGURED, detail: `${ALERT_WEBHOOK_RECEIPT_URL_ENV_VAR} unset` }
    }
    try {
      const u = new URL(base)
      u.searchParams.set("alert_id", alertId)
      url = u.toString()
    } catch {
      return { ok: false, unauthorized: false, code: RECEIVER_INVALID, detail: `${ALERT_WEBHOOK_RECEIPT_URL_ENV_VAR} is not a valid URL` }
    }
  }
  let res: { status: number; json: () => Promise<unknown> }
  let body: unknown
  const controller = new AbortController()
  const timeoutMs = positiveInt(env[ALERT_CHANNEL_TIMEOUT_ENV_VAR], 5000)
  let timer: ReturnType<typeof setTimeout> | undefined
  let invalidJson = false
  try {
    // Jeden limit obejmuje nagłówki i ciało. Abort przerywa również odczyt undici.
    const response = await Promise.race([
      (async () => {
        const response = await fetchImpl(url, { method: "GET", headers, signal: controller.signal })
        let payload: unknown
        if (response.status >= 200 && response.status < 300) {
          try {
            payload = await response.json()
          } catch (err) {
            if (controller.signal.aborted) throw err
            invalidJson = true
          }
        }
        return { response, payload }
      })(),
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => {
          reject(new Error(`receipt_read_timeout_${timeoutMs}ms`))
          controller.abort()
        }, timeoutMs)
      }),
    ])
    res = response.response
    body = response.payload
  } catch (err) {
    return { ok: false, unauthorized: false, code: RECEIVER_UNREACHABLE, detail: sanitizeAttemptError(String((err as Error)?.message ?? err)) }
  } finally {
    clearTimeout(timer)
  }
  if (res.status === 401 || res.status === 403) {
    return { ok: false, unauthorized: true, code: RECEIVER_UNAUTHORIZED, detail: `receipt_read_http_status_${res.status}` }
  }
  if (res.status === 404) return { ok: false, unauthorized: false, code: RECEIPT_NOT_FOUND, detail: "receipt_read_http_status_404" }
  if (res.status < 200 || res.status >= 300) {
    return { ok: false, unauthorized: false, code: RECEIVER_REJECTED, detail: `receipt_read_http_status_${res.status}` }
  }
  if (invalidJson) {
    return { ok: false, unauthorized: false, code: RECEIPT_UNCORRELATED, detail: "receipt body is not JSON" }
  }
  if (channel === "sentry") {
    if (!body || typeof body !== "object" || Array.isArray(body)) {
      return { ok: false, unauthorized: false, code: RECEIPT_MALFORMED, detail: "sentry event body is not an object" }
    }
    const ev = body as { eventID?: unknown; id?: unknown; tags?: unknown }
    const tags = Array.isArray(ev.tags) ? ev.tags : []
    const tagged = tags.some(
      (t) => !!t && typeof t === "object" && (t as { key?: unknown }).key === "alert_id" && (t as { value?: unknown }).value === alertId
    )
    const id = ev?.eventID ?? ev?.id
    if (!tagged || !id) return { ok: false, unauthorized: false, code: RECEIPT_UNCORRELATED, detail: "sentry event without alert_id tag" }
    return { ok: true, receipt: { channel, alert_id: alertId, receiver_ref: String(id), read_at } }
  }
  const rawEntries = Array.isArray(body)
    ? body
    : body && typeof body === "object"
      ? ((body as { entries?: unknown }).entries ?? [])
      : undefined
  if (!Array.isArray(rawEntries)) {
    return { ok: false, unauthorized: false, code: RECEIPT_MALFORMED, detail: "webhook sink body without entries array" }
  }
  const entries = rawEntries
  const hits = entries.filter(
    (e): e is { id?: unknown; alert_id?: unknown } => !!e && typeof e === "object" && (e as { alert_id?: unknown }).alert_id === alertId
  )
  if (!hits.length) {
    return { ok: false, unauthorized: false, code: entries.length ? RECEIPT_UNCORRELATED : RECEIPT_NOT_FOUND, detail: `webhook sink entries=${entries.length}` }
  }
  // Brak id wpisu nie pozwala policzyć odbiorów; alert_id nie jest id odbioru.
  if (hits.some((hit) => typeof hit.id !== "string" || !hit.id)) {
    return { ok: false, unauthorized: false, code: RECEIPT_MALFORMED, detail: "webhook sink entry without receiver id" }
  }
  const receiver_refs = hits.map((hit) => String(hit.id))
  return { ok: true, receipt: { channel, alert_id: alertId, receiver_ref: receiver_refs[0], receiver_refs, read_at } }
}

/**
 * AC2/AC3 — werdykt odbioru dla jednego alarmu: wynik nadawcy (2xx) NIE wystarcza;
 * `PASS` tylko z odczytem odbiorcy skorelowanym z `alertId`.
 */
export async function confirmAlertReceipt(
  alertId: string,
  delivery: AlertDeliveryResult,
  deps: ReceiptDeps = {}
): Promise<AlertReceiptVerdict> {
  const probe = probeZ5(deps)
  const errors = attemptError(delivery)
  const nlr = (reason: string, extra: string[] = []): AlertReceiptVerdict => ({
    verdict: "NEEDS-LIVE-RUN",
    alert_id: alertId,
    delivered_via: "",
    reason,
    raw: [...probe.raw, ...extra],
    probed_at: probe.probed_at,
  })
  if (delivery.status !== "delivered") {
    if (delivery.status === "failed") {
      if (isUnauthorized(errors)) return nlr(RECEIVER_UNAUTHORIZED, [`attempts=${errors}`])
      // Nieważny odbiornik (zły DSN/URL zadeklarowanego kanału) = FAIL, nie cisza (KU-72.1).
      if (/nie jest poprawnym URL|nie ma klucza albo projektu|AlertChannelConfigError/.test(errors)) {
        return { verdict: "FAIL", alert_id: alertId, delivered_via: "", error_code: RECEIVER_INVALID, detail: errors }
      }
      if (delivery.code === "ALERT_CHANNEL_NOT_CONFIGURED" || probe.status !== "READY") {
        return nlr(Z5_MISSING, [`delivery=${delivery.code}`, `attempts=${errors || "-"}`])
      }
      return { verdict: "FAIL", alert_id: alertId, delivered_via: "", error_code: RECEIVER_REJECTED, detail: `${delivery.code}: ${errors}` }
    }
    return { verdict: "FAIL", alert_id: alertId, delivered_via: "", error_code: RECEIPT_NOT_FOUND, detail: `delivery=${delivery.status}` }
  }
  let read: ReadResult
  try {
    read = await readReceipt(delivery.delivered_via, alertId, deps)
  } catch (err) {
    read = { ok: false, unauthorized: false, code: RECEIPT_MALFORMED, detail: sanitizeAttemptError(String((err as Error)?.message ?? err)) }
  }
  if (read.ok) return { verdict: "PASS", alert_id: alertId, delivered_via: delivery.delivered_via, receipt: read.receipt }
  if (read.unauthorized) return nlr(read.code === RECEIVER_UNAUTHORIZED ? RECEIVER_UNAUTHORIZED : Z5_MISSING, [`receipt=${read.code} ${read.detail}`])
  return { verdict: "FAIL", alert_id: alertId, delivered_via: "", error_code: read.code, detail: read.detail }
}

/** Formatuje wynik sondy/werdyktu jako tekst evidence (bez sekretów). */
export function formatReceiptEvidence(v: AlertReceiptVerdict): string {
  if (v.verdict === "NEEDS-LIVE-RUN") return [`verdict=NEEDS-LIVE-RUN`, `reason=${v.reason}`, ...v.raw].join("\n")
  if (v.verdict === "FAIL") return [`verdict=FAIL`, `alert_id=${v.alert_id}`, `delivered_via=`, `error_code=${v.error_code}`, `detail=${sanitizeAttemptError(v.detail)}`].join("\n")
  return [`verdict=PASS`, `alert_id=${v.alert_id}`, `delivered_via=${v.delivered_via}`, `receiver_ref=${v.receipt.receiver_ref}`, `read_at=${v.receipt.read_at}`].join("\n")
}

export { AlertChannelConfigError }
