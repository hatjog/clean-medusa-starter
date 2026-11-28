/**
 * v1.17.0 Story 3.2 (AD-78, ADR-268) — class `operator` entry points.
 *
 * The closed set of routes that may enter the operator context
 * (`runInOperatorContext`, state 2 of 3 of the RLS pool hook). Every entry is
 * mounted with `authenticate("user")` + `operatorAuthMiddleware`, so the actor
 * is a real admin user (a person). The set is data in
 * `_bmad-output/releases/v1.17.0/implementation-artifacts/evidence/populacje/sm-1-powierzchnie.d/operator.json`;
 * the gate `platform-boot-guards/operator-context-carrier` compares both.
 *
 * Moved here from `api/middlewares.ts` (matchers `/admin/operator/*` and
 * `/admin/recovery`) without changing their middleware chains.
 */
import {
  authenticate,
  type MedusaNextFunction,
  type MedusaRequest,
  type MedusaResponse,
} from "@medusajs/framework/http"

import { resolveRuntimeInstanceId } from "../../lib/market-context"
import {
  runInOperatorContext,
  type OperatorContextAuditEntry,
  type OperatorContextAuditSink,
} from "../../lib/rls-pool-hook"
import {
  operatorAuthMiddleware,
  type OperatorAuthContext,
} from "../../middlewares/with-operator-auth"

type Middleware = (
  req: MedusaRequest,
  res: MedusaResponse,
  next: MedusaNextFunction
) => unknown

export type OperatorRouteMiddleware = {
  method?: Array<"GET" | "POST" | "PUT" | "PATCH" | "DELETE">
  matcher: string
  middlewares: Middleware[]
}

/** Matchers of class `operator` (parity with the `operator.json` fragment). */
export const OPERATOR_ENTRY_MATCHERS = Object.freeze([
  "/admin/operator/*",
  "/admin/recovery",
] as const)

export function buildOperatorRouteMiddlewares(deps: {
  requestLogMetricsMiddleware: Middleware
}): OperatorRouteMiddleware[] {
  return [
    // cc-4 F-01: /admin/operator/* GP operator surface MUST mount
    // authenticate("user") + operatorAuthMiddleware so audit `actor_id` is
    // always a real Medusa admin user, never the literal "admin" fallback,
    // and customer/vendor JWTs cannot reach the handlers via cookie collisions.
    {
      matcher: "/admin/operator/*",
      middlewares: [
        authenticate("user", ["session", "bearer"]),
        operatorAuthMiddleware,
        deps.requestLogMetricsMiddleware,
      ],
    },
    // v1.16.0 Story 4.7: jedno wejście odczytu trzech populacji recovery pod RLS.
    {
      method: ["GET"],
      matcher: "/admin/recovery",
      middlewares: [
        authenticate("user", ["session", "bearer"]),
        operatorAuthMiddleware,
      ],
    },
  ]
}

type LoggerLike = { info?: (message: string, meta?: unknown) => void }

/** Audit sink writing one structured record per entry (actor, route, time, instance). */
export function createOperatorContextLogAudit(logger: LoggerLike | undefined): OperatorContextAuditSink {
  return (entry: OperatorContextAuditEntry) => {
    if (!logger?.info) {
      throw new Error("operator context audit sink has no logger")
    }
    logger.info(`[operator-context] ${JSON.stringify(entry)}`)
  }
}

function resolveLogger(req: MedusaRequest): LoggerLike | undefined {
  try {
    return req.scope?.resolve("logger") as LoggerLike | undefined
  } catch {
    return undefined
  }
}

/**
 * The single production entry into the operator context: a route handler of
 * class `operator` wraps its no-market read in this call. The actor comes
 * from `req.operatorAuth` (set only by `operatorAuthMiddleware`).
 */
export async function runOperatorRoute<T>(
  req: MedusaRequest,
  fn: () => Promise<T>,
  options: { audit?: OperatorContextAuditSink; instanceId?: string | null } = {}
): Promise<T> {
  const operatorAuth = (req as MedusaRequest & { operatorAuth?: OperatorAuthContext }).operatorAuth
  return runInOperatorContext(
    {
      operatorAuth,
      route: `${req.method ?? "GET"} ${req.path ?? req.url ?? ""}`.trim(),
      instanceId: options.instanceId ?? resolveRuntimeInstanceId(),
      audit: options.audit ?? createOperatorContextLogAudit(resolveLogger(req)),
    },
    fn
  )
}
