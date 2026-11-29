/**
 * v1.17.0 Story 4.1 fix (DW-15-480, ADR-273) — smoke trigger surface for the
 * money-path harness member `rls-hook-smoke-harness:job-tick-sweeper-nonempty`
 * (AD-81[1], KU-81.2).
 *
 * The routes live under the existing class `operator` matcher
 * (`/admin/operator/*`: `authenticate("user")` + `operatorAuthMiddleware`);
 * this module adds no matcher and no entry to the operator class.
 *
 * Fail-closed: the surface exists ONLY with explicit `GP_SMOKE_JOB_TRIGGERS=1`
 * AND a test instance (`GP_INSTANCE_ID=gp-test` or a `*_test` database in
 * `DATABASE_URL`). Any other case answers 404 (the route does not exist),
 * never 403.
 */
import type { MedusaRequest, MedusaResponse } from "@medusajs/framework/http"

import { config as autoRedeemConfig } from "../subscribers/entitlement-auto-redeem"

export const SMOKE_JOB_TRIGGERS_ENV = "GP_SMOKE_JOB_TRIGGERS" as const
export const SMOKE_TEST_INSTANCE_ID = "gp-test" as const

export type SmokeTriggerGate =
  | { enabled: true; basis: "instance_id" | "database_test" }
  | { enabled: false; reason: "flag_missing" | "not_test_instance" }

export function databaseNameFromUrl(url: string | undefined): string | null {
  if (!url) return null
  try {
    const name = new URL(url).pathname.replace(/^\//, "")
    return name ? decodeURIComponent(name) : null
  } catch {
    return null
  }
}

/** Pure verdict of the gate; every condition is required. */
export function evaluateSmokeTriggerGate(
  env: Record<string, string | undefined>
): SmokeTriggerGate {
  if (env[SMOKE_JOB_TRIGGERS_ENV] !== "1") return { enabled: false, reason: "flag_missing" }
  if (env.GP_INSTANCE_ID === SMOKE_TEST_INSTANCE_ID) return { enabled: true, basis: "instance_id" }
  const db = databaseNameFromUrl(env.DATABASE_URL)
  if (db && /_test$/.test(db)) return { enabled: true, basis: "database_test" }
  return { enabled: false, reason: "not_test_instance" }
}

/** Invalid trigger input — mapped to 400 by `runSmokeTrigger` (after the gate). */
export class SmokeTriggerBadRequestError extends Error {
  constructor(readonly field: string) {
    super(`invalid ${field}`)
    this.name = "SmokeTriggerBadRequestError"
  }
}

/** Jawny kod porażki producenta; odpowiedź smoke nie ujawnia treści wyjątku. */
export class SmokeTriggerFailureError extends Error {
  constructor(readonly error_code: string) {
    super("smoke trigger failed")
    this.name = "SmokeTriggerFailureError"
  }
}

type LoggerLike = { info?: (message: string) => void }

export type SmokeTriggerAuditEntry = {
  event: "operator_smoke_trigger"
  actor_id: string
  route: string
  at: string
  instance_id: string | null
  outcome: "started" | "ok" | "error"
}

function resolveLogger(req: MedusaRequest): LoggerLike | undefined {
  try {
    return req.scope?.resolve("logger") as LoggerLike | undefined
  } catch {
    return undefined
  }
}

/**
 * Runs a smoke trigger behind the gate with one audit record per call (actor,
 * route, time, instance — shape of KU-78.6). Gate closed → 404. No actor or
 * no audit sink → 401/500 before any work (fail-closed).
 */
export async function runSmokeTrigger(
  req: MedusaRequest,
  res: MedusaResponse,
  work: () => Promise<Record<string, unknown>>,
  env: Record<string, string | undefined> = process.env
): Promise<void> {
  const gate = evaluateSmokeTriggerGate(env)
  if (!gate.enabled) {
    res.status(404).json({ type: "not_found", message: "Not Found" })
    return
  }
  const actorId = (req as MedusaRequest & { operatorAuth?: { actor_id?: string } }).operatorAuth?.actor_id
  if (!actorId) {
    res.status(401).json({ type: "unauthorized", message: "operator actor required" })
    return
  }
  const logger = resolveLogger(req)
  if (!logger?.info) {
    res.status(500).json({ type: "audit_unavailable", message: "smoke trigger audit sink has no logger" })
    return
  }
  const audit = (outcome: SmokeTriggerAuditEntry["outcome"]) => {
    const entry: SmokeTriggerAuditEntry = {
      event: "operator_smoke_trigger",
      actor_id: actorId,
      route: `${req.method ?? "POST"} ${req.path ?? req.url ?? ""}`.trim(),
      at: new Date().toISOString(),
      instance_id: env.GP_INSTANCE_ID ?? null,
      outcome,
    }
    logger.info?.(`[operator-smoke-trigger] ${JSON.stringify(entry)}`)
  }
  // KU-78.6 (codex fix 4.1, 2026-11-28): the record is written BEFORE the work; a sink
  // that throws is a refusal — the job does not run and the event is not emitted.
  try {
    audit("started")
  } catch {
    res.status(500).json({ type: "audit_unavailable", message: "smoke trigger audit write failed before work" })
    return
  }
  const closeAudit = (outcome: "ok" | "error"): boolean => {
    try {
      audit(outcome)
      return true
    } catch {
      return false
    }
  }
  let body: Record<string, unknown>
  try {
    body = await work()
  } catch (err) {
    closeAudit("error")
    if (err instanceof SmokeTriggerBadRequestError) {
      res.status(400).json({ type: "invalid_data", field: err.field })
      return
    }
    if (err instanceof SmokeTriggerFailureError) {
      res.status(500).json({ type: "smoke_trigger_failed", error_code: err.error_code })
      return
    }
    res.status(500).json({ type: "smoke_trigger_failed", message: (err as Error)?.name ?? "Error" })
    return
  }
  if (!closeAudit("ok")) {
    // The work already ran (the "started" record names it); the outcome record is missing.
    res.status(500).json({ type: "audit_incomplete", message: "smoke trigger ran but the outcome audit write failed" })
    return
  }
  res.status(200).json(body)
}

/** Event of the subscriber `entitlement-auto-redeem` (read from its config, not copied). */
export const BOOKING_CONFIRMED_EVENT = autoRedeemConfig.event as string

const SAFE_ID_RE = /^[A-Za-z0-9_\-]{1,128}$/

export function bookingConfirmedPayload(body: unknown): {
  entitlement_id: string
  booking_ref: string
  market_id?: string
} {
  const b = (body ?? {}) as Record<string, unknown>
  const entitlementId = b.entitlement_id
  if (typeof entitlementId !== "string" || !SAFE_ID_RE.test(entitlementId)) {
    throw new SmokeTriggerBadRequestError("entitlement_id")
  }
  const bookingRef = b.booking_ref ?? `smoke-${entitlementId}`
  if (typeof bookingRef !== "string" || !SAFE_ID_RE.test(bookingRef)) {
    throw new SmokeTriggerBadRequestError("booking_ref")
  }
  const out: { entitlement_id: string; booking_ref: string; market_id?: string } = {
    entitlement_id: entitlementId,
    booking_ref: bookingRef,
  }
  if (b.market_id !== undefined) {
    if (typeof b.market_id !== "string" || !SAFE_ID_RE.test(b.market_id)) {
      throw new SmokeTriggerBadRequestError("market_id")
    }
    out.market_id = b.market_id
  }
  return out
}

