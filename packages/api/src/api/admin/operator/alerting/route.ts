/**
 * Story v160-8-5: GET /admin/operator/alerting — firing alerts + 24h history
 * + auto-rollback history. POST /run triggers re-evaluation.
 */

import type { MedusaRequest, MedusaResponse } from "@medusajs/framework/http"
import { ContainerRegistrationKeys } from "@medusajs/framework/utils"
import type { Knex } from "knex"
import { isRlsPoolHookInstalled } from "../../../../lib/rls-pool-hook"
import { resolveSystemMarketRoster, runInSingleMarketContext } from "../../../../lib/system-market-roster"
import {
  evaluateAlerts,
  listConfiguredAlerts,
} from "../../../../lib/alert-evaluator"
import {
  getRollbackHistory24h,
  runAlertEvaluatorTick,
  getFiringHistory24h,
  getLastTick,
  getTickHistory24h,
  SCHEDULE_CRON,
  SCHEDULE_NAME,
} from "../../../../jobs/alert-evaluator-cron"

async function inAlertingContext<T>(req: MedusaRequest, db: Knex, work: () => Promise<T>): Promise<T> {
  if (!isRlsPoolHookInstalled(db)) return work()
  const logger = req.scope.resolve("logger") as { error: (message: string, meta?: unknown) => void }
  const origin = { surface: "workflow" as const, name: "operator-alerting" }
  const [anchor] = await resolveSystemMarketRoster(req.scope, origin, logger)
  // Globalne tabele flag i historii wymagają jednego ticka, tak jak w cron 3.5.
  return runInSingleMarketContext(anchor, origin, logger, work)
}

async function readAlerting(req: MedusaRequest, db: Knex) {
  const current = await evaluateAlerts({
    db,
    scope: req.scope as { resolve: (key: string) => unknown },
  })
  const tick_history_24h = await getTickHistory24h(db)

  // Parse ?rollback_limit=<N> — strict integer regex; clamp [1, 500];
  // fallback to default 50 on invalid input. Handles array-type query params
  // (last value wins) per Express duplicate-key behavior.
  const rawQuery = req.query?.rollback_limit
  const rawValue = Array.isArray(rawQuery)
    ? String(rawQuery[rawQuery.length - 1] ?? "")
    : String(rawQuery ?? "")
  const rollback_limit = /^-?\d+$/.test(rawValue.trim())
    ? (() => {
        const parsed = Number.parseInt(rawValue.trim(), 10)
        return Number.isFinite(parsed) && parsed >= 1 && parsed <= 500
          ? parsed
          : 50
      })()
    : 50

  return {
    firing: current.firing,
    history_24h: await getFiringHistory24h(db),
    auto_rollback_history: await getRollbackHistory24h(db, { limit: rollback_limit }),
    configured: listConfiguredAlerts(),
    computed_at: current.computed_at,
    tick_history_24h,
    last_tick: tick_history_24h[0] ?? (await getLastTick(db)),
    scheduler: {
      name: SCHEDULE_NAME,
      schedule: SCHEDULE_CRON,
    },
  }
}

export async function GET(req: MedusaRequest, res: MedusaResponse): Promise<void> {
  const db = req.scope.resolve(ContainerRegistrationKeys.PG_CONNECTION) as Knex
  res.json(await inAlertingContext(req, db, () => readAlerting(req, db)))
}

export async function POST(
  req: MedusaRequest,
  res: MedusaResponse,
): Promise<void> {
  const db = req.scope.resolve(ContainerRegistrationKeys.PG_CONNECTION) as Knex
  const tick = await inAlertingContext(req, db, () => runAlertEvaluatorTick({
    db,
    scope: req.scope as { resolve: (key: string) => unknown },
    triggered_by: "manual",
  }))
  res.json(tick)
}
