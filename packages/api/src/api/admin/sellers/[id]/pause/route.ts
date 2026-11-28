/**
 * POST /admin/sellers/:id/pause — compatibility proxy for Mercur 2 seller suspension.
 *
 * Story v160-1-7.1 keeps this route as a thin telemetry-preserving proxy while
 * replacing the legacy GP `paused` / `disabled` states with Mercur 2 native
 * `suspended` / `terminated`.
 *
 * Atomic transaction shape (per architecture.md L450-464 + ADR-074):
 *
 *   BEGIN;
 *   SELECT id, status, version FROM seller WHERE id = $1 FOR UPDATE;
 *   UPDATE seller SET status = 'suspended', version = version + 1 WHERE id = $1;
 *   INSERT INTO seller_status_change_audit (
 *     id, market_id, seller_id, prev_status, new_status,
 *     affected_orders, runtime_context, reason, changed_by, changed_at
 *   ) VALUES (
 *     $uuid, $market_id, $seller_id, $prev_status, 'suspended',
 *     (SELECT COALESCE(jsonb_agg(o.id ORDER BY o.created_at ASC), '[]'::jsonb)
 *        FROM orders o WHERE o.seller_id = $seller_id AND o.status = 'in_flight'),
 *     $runtime_context, $reason, $actor_id, transaction_timestamp()
 *   );
 *   COMMIT;
 *
 *   -- Then OUTSIDE the tx:
 *   redis.publish('seller.status.changed', payload);
 *
 * The Redis PUBLISH is intentionally outside the tx — keeping pub/sub inside the
 * tx holds the underlying connection open while subscribers process the message,
 * which would extend the SELECT FOR UPDATE row-lock window and starve other
 * checkout writers (B12 fire drill SLA risk).
 *
 * T1 (= DB COMMIT timestamp via `transaction_timestamp()`) and T2 (= first pub/sub
 * subscriber ack) are emitted via `lib/instrumentation/flag-propagation.ts`. T3
 * (= first cart-settlement abort observed) is recorded in the storefront and
 * correlated by `seller_id` + `t1_db_commit`.
 */

import type { MedusaRequest, MedusaResponse } from "@medusajs/framework/http"
import { ContainerRegistrationKeys } from "@medusajs/framework/utils"
import { randomUUID } from "node:crypto"
import { resolveMoneyPathPgPool } from "../../../../../lib/rls-connection-source"

import { emitFlagPropagationT1, emitFlagPropagationT2 } from "../../../../../lib/instrumentation/flag-propagation"
import { extractActorIdOrThrow, requireCapability } from "../../../../../lib/capability-check"
import {
  readMarketIdHeader,
  resolveAdminMarketContext,
} from "../../../../../lib/admin-market-context"

/**
 * Minimum character length for an override reason (AC4).
 * Enforce non-trivial justification — a single word is insufficient for
 * audit purposes given the high-risk nature of the capability.
 */
const OVERRIDE_REASON_MIN_LENGTH = 10

type PauseRequestBody = {
  reason?: string
  /**
   * When set, the caller is signalling that this pause is part of a B12 fire
   * drill rehearsal — the propagation event payload includes a `drill_id` so
   * downstream PostHog dashboards can isolate drill noise from real ops events.
   */
  drill_id?: string
  /**
   * When true, the caller is invoking the FR54 training-cert gate override
   * path. Requires capability `vendor.lifecycle.override_training_cert` and
   * a non-empty reason of at least 10 characters (AC1/AC4).
   */
  override?: boolean
}

type PgClient = {
  query: <T = Record<string, unknown>>(
    text: string,
    values?: ReadonlyArray<unknown>
  ) => Promise<{ rows: T[] }>
  release?: () => void
}

type PgPool = {
  connect: () => Promise<PgClient>
}

type RedisPublisher = {
  publish: (channel: string, message: string) => Promise<number>
}

type Logger = {
  info?: (message: string, meta?: Record<string, unknown>) => void
  warn?: (message: string, meta?: Record<string, unknown>) => void
  error?: (message: string, meta?: Record<string, unknown>) => void
}

const extractMarketId = (req: MedusaRequest): string => {
  // Mercur convention: market id is supplied via `X-Gp-Market-Id` header (Step 5
  // Supplement L1721) OR derived from the seller row in the same tx (fallback).
  // cc-4 F-03: the value is no longer used verbatim — `resolveAdminMarketContext`
  // verifies the admin holds an `admin_market_grants` row for the requested
  // market (super-admins bypass) before the tx proceeds.
  return readMarketIdHeader(req) ?? ""
}

// @ar45-admin-exclusion: admin seller pause is cross-market by design per AR44
// §admin-exclusion. market_id is resolved from `x-gp-market-id` header OR
// `seller.market_id` from the DB row in-tx (effectiveMarketId), NOT from ALS.
// Story v160-cleanup-61 review fix M4 — replaces baseline FP suppression.
export async function POST(req: MedusaRequest, res: MedusaResponse): Promise<void> {
  const sellerId = (req.params as { id?: string }).id
  if (!sellerId) {
    res.status(400).json({ code: "INVALID_INPUT", message: "seller id required" })
    return
  }

  const body = (req.body ?? {}) as PauseRequestBody

  // [AI-Review][MEDIUM fix] Reject truthy non-boolean override values so operators
  // do not believe the override path was invoked when the client mis-serialised the
  // field (e.g. "true" string or 1 instead of true). Strict-equality below remains
  // the gate decision; this guard turns silent path-skip into an explicit error.
  if (body.override !== undefined && typeof body.override !== "boolean") {
    res.status(400).json({
      code: "INVALID_OVERRIDE_TYPE",
      message:
        "`override` must be a JSON boolean (true/false) — string/number values are rejected to avoid silent path skips",
    })
    return
  }
  const isOverride = body.override === true
  const reason = body.reason?.trim()

  // [AI-Review][HIGH fix] AC4 contract: when override=true ALL three failure
  // modes (missing, blank-after-trim, < min length) MUST return
  // OVERRIDE_REASON_REQUIRED. The non-override path keeps REASON_REQUIRED
  // unchanged (AC5 regression guard).
  if (isOverride) {
    if (!reason || reason.length < OVERRIDE_REASON_MIN_LENGTH) {
      res.status(400).json({
        code: "OVERRIDE_REASON_REQUIRED",
        message: `Override reason must be at least ${OVERRIDE_REASON_MIN_LENGTH} characters after trimming, per FR54 training-cert override audit obligation`,
      })
      return
    }
  } else if (!reason) {
    res.status(400).json({
      code: "REASON_REQUIRED",
      message: "ADR-074 mandates an audit `reason` for every status transition",
    })
    return
  }

  let actorId: string
  try {
    actorId = extractActorIdOrThrow(req)
  } catch {
    res.status(401).json({ code: "UNAUTHORIZED", message: "Valid admin session required" })
    return
  }

  // cc-4 F-03: verify the admin holds a grant for the requested market BEFORE
  // any DB row-lock or audit emission. Without this, an authenticated admin
  // could supply `x-gp-market-id: <any market>` and have audit rows attributed
  // to a market they have no operational authority over.
  const marketGuard = await resolveAdminMarketContext(req)
  if (!marketGuard.ok) {
    res.status(marketGuard.status).json({
      code: marketGuard.code,
      message: marketGuard.message,
    })
    return
  }
  const marketId = extractMarketId(req)
  const logger = (req.scope.resolve(ContainerRegistrationKeys.LOGGER) as unknown as Logger | undefined) ?? {}

  // AC1/AC2 — capability gate for the override path.
  // Must be evaluated BEFORE any DB write or audit row is emitted.
  if (isOverride) {
    const cap = await requireCapability(req, "vendor.lifecycle.override_training_cert")
    if (!cap.ok) {
      // [AI-Review][MEDIUM fix] Emit a structured warn-level audit log on
      // capability denial so SecOps can detect repeated failed override
      // attempts (signal class TF-91 was filed for). When cleanup-42 lands
      // the real grants table, this is the canonical baseline for alerting
      // on misconfigured grants.
      logger.warn?.("seller.pause override capability denied", {
        sellerId,
        actorId,
        capability: "vendor.lifecycle.override_training_cert",
        route: "POST /admin/sellers/:id/pause",
      })
      res.status(cap.status).json(cap.body)
      return
    }
  }

  // Resolve PG pool + Redis client from the Medusa container. The keys below
  // match the convention used by `gp-core` (see `src/modules/gp-core/service.ts`).
  let pool: PgPool
  let redis: RedisPublisher | undefined
  try {
    // v1.17.0 Story 4.1 (AD-81): WYŁĄCZNIE PG_CONNECTION — bez `__pg_pool__`.
    pool = resolveMoneyPathPgPool<PgPool>(req.scope, "POST /admin/sellers/:id/pause")
  } catch {
    res.status(500).json({ code: "PG_POOL_UNAVAILABLE", message: "pg pool not registered" })
    return
  }
  try {
    redis = req.scope.resolve("__redis_publisher__") as RedisPublisher
  } catch {
    redis = undefined // pub/sub fan-out will degrade gracefully (logged + Sentry breadcrumb).
  }

  // v1.17.0 Story 4.1 fix (S1-R5 MEDIUM): pula PG_CONNECTION jest łatana hookiem
  // RLS, a matcher `/admin/sellers/*` nie niesie kontekstu rynku — `connect()`
  // dostaje wtedy odmowę hooka (`RlsMarketContextRequiredError`). Odmowa wychodzi
  // jako NAZWANY błąd (kod + przyczyna), a nie nieobsłużony wyjątek handlera.
  // Brak kontekstu operatorskiego dla tej trasy: DW (story 4.1, File List).
  let client: PgClient
  try {
    client = await pool.connect()
  } catch (err) {
    const reason =
      (err as { error_code?: unknown })?.error_code ??
      (err as Error)?.name ??
      "unknown"
    logger.error?.("seller.pause PG_CONNECTION acquire failed", {
      sellerId,
      route: "POST /admin/sellers/:id/pause",
      reason,
    })
    res.status(500).json({
      code: "PG_POOL_UNAVAILABLE",
      reason,
      message: "pg connection unavailable for admin seller pause (market context required)",
    })
    return
  }
  const auditId = randomUUID()
  let prevStatus: string | undefined
  let t1DbCommit: Date | undefined
  let affectedOrders: string[] = []

  try {
    await client.query("BEGIN")

    // 1) Row-lock + read prior status (FOR UPDATE) so we serialize concurrent admin clicks.
    const sellerRows = await client.query<{
      id: string
      status: string
      version: number
      market_id: string
    }>(
      'SELECT id, status, version, market_id FROM seller WHERE id = $1 FOR UPDATE',
      [sellerId]
    )
    if (sellerRows.rows.length === 0) {
      await client.query("ROLLBACK")
      res.status(404).json({ code: "SELLER_NOT_FOUND", message: `seller ${sellerId} not found` })
      return
    }
    const sellerRow = sellerRows.rows[0]
    prevStatus = sellerRow.status
    const effectiveMarketId = marketId || sellerRow.market_id

    // cc-4 F-03: if no header was supplied, the intrinsic seller.market_id
    // still flows into audit — verify the admin has access to THAT market too.
    // Super-admins bypass; non-super-admins without an admin_market_grants row
    // for the seller's market are rejected here so cross-market admin actions
    // cannot be laundered via "let the DB row decide".
    if (!marketId && effectiveMarketId) {
      const intrinsicGuard = await resolveAdminMarketContext(req, {
        intrinsicMarketId: effectiveMarketId,
      })
      if (!intrinsicGuard.ok) {
        await client.query("ROLLBACK")
        res.status(intrinsicGuard.status).json({
          code: intrinsicGuard.code,
          message: intrinsicGuard.message,
        })
        return
      }
    }

    if (prevStatus === "suspended") {
      // Idempotent — abort silently, do not re-emit propagation event.
      await client.query("ROLLBACK")
      res.status(200).json({ ok: true, idempotent: true, status: "suspended" })
      return
    }

    if (prevStatus === "terminated") {
      // ADR-074: `terminated` is terminal — admin suspension is a no-op.
      await client.query("ROLLBACK")
      res.status(409).json({
        code: "TERMINATED_TERMINAL",
        message: "ADR-074 forbids suspended→open OR terminated→suspended without manual re-enable workflow",
      })
      return
    }

    // 2) Flip status + bump optimistic-lock `version`.
    await client.query(
      'UPDATE seller SET status = $1, version = version + 1 WHERE id = $2',
      ["suspended", sellerId]
    )

    // 3) Audit row — `affected_orders` populated via subselect for atomicity.
    //    ORDER BY created_at ASC keeps determinism for the AC-FLAG-1.3-07 contract.
    //    market_id = effectiveMarketId (ALS-resolved via extractMarketId or seller row; admin route — AR44 §admin-exclusion)
    const auditInsert = await client.query<{
      changed_at: Date
      affected_orders: string[]
    }>(
      `INSERT INTO seller_status_change_audit (
         id, market_id, seller_id, prev_status, new_status,
         affected_orders, runtime_context, reason, changed_by, changed_at
       ) VALUES (
         $1, $2, $3, $4, 'suspended',
         COALESCE(
           (SELECT jsonb_agg(o.id ORDER BY o.created_at ASC)
              FROM orders o
             WHERE o.seller_id = $3 AND o.status = 'in_flight'),
           '[]'::jsonb
         ),
         $5::jsonb, $6, $7, transaction_timestamp()
       )
       RETURNING changed_at, affected_orders`,
      [
        auditId,
        effectiveMarketId,
        sellerId,
        prevStatus,
        // AC3 — when override=true, extend runtime_context with override flag
        // and override_reason so the audit trail captures the justification.
        // No schema change required: runtime_context is a JSONB column.
        JSON.stringify({
          vendor_mor_enabled: true,
          drill_id: body.drill_id ?? null,
          ...(isOverride ? { override: true, override_reason: reason } : {}),
        }),
        reason,
        actorId,
      ]
    )
    t1DbCommit = auditInsert.rows[0]?.changed_at
    affectedOrders = auditInsert.rows[0]?.affected_orders ?? []

    await client.query("COMMIT")
  } catch (err) {
    try {
      await client.query("ROLLBACK")
    } catch {
      // best-effort rollback; primary error is what we surface.
    }
    logger.error?.("seller.pause tx failed", { sellerId, err: (err as Error).message })
    res.status(500).json({ code: "TX_FAILED", message: (err as Error).message })
    return
  } finally {
    client.release?.()
  }

  // 4) Emit T1 instrumentation (post-COMMIT) so the SLA timer starts at the
  //    DB-canonical commit timestamp, not the application clock.
  emitFlagPropagationT1({
    marketId,
    sellerId,
    flagName: "seller.status",
    t1DbCommit: t1DbCommit ?? new Date(),
    drillId: body.drill_id,
  })

  // 5) Emit Redis pub/sub OUTSIDE the tx. T2 = first subscriber ack proxy
  //    (Redis `PUBLISH` reply = subscriber count).
  let t2SubscriberAckCount = 0
  if (redis) {
    try {
      t2SubscriberAckCount = await redis.publish(
        "seller.status.changed",
        JSON.stringify({
          schema: "seller.status.changed.v1",
          market_id: marketId,
          seller_id: sellerId,
          prior_status: prevStatus,
          new_status: "suspended",
          actor_id: actorId,
          timestamp_t1_db_commit: t1DbCommit?.toISOString(),
          affected_orders: affectedOrders,
          drill_id: body.drill_id ?? null,
        })
      )
    } catch (err) {
      logger.warn?.("seller.pause redis publish failed (degraded)", {
        sellerId,
        err: (err as Error).message,
      })
    }
  } else {
    logger.warn?.("seller.pause redis publisher unavailable — propagation will rely on canary scrape", {
      sellerId,
    })
  }

  emitFlagPropagationT2({
    marketId,
    sellerId,
    flagName: "seller.status",
    t1DbCommit: t1DbCommit ?? new Date(),
    t2RedisAckAt: new Date(),
    subscriberAckCount: t2SubscriberAckCount,
    drillId: body.drill_id,
  })

  res.status(200).json({
    ok: true,
    seller_id: sellerId,
    prev_status: prevStatus,
    new_status: "suspended",
    affected_orders: affectedOrders,
    audit_id: auditId,
    t1_db_commit: t1DbCommit?.toISOString(),
  })
}
