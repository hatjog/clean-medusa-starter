/**
 * RLS Pool Hook — Story 10-3, hardened in 10-9
 *
 * Monkey-patches Knex's acquireConnection/releaseConnection to inject
 * SET ROLE medusa_store + SET app.gp_market_id on every connection
 * acquired from the pool within a store-request AsyncLocalStorage context.
 *
 * Why: MikroORM forks its EntityManager per query and acquires connections
 * from the Knex pool independently. A Knex transaction with SET LOCAL
 * doesn't propagate to MikroORM queries. This hook ensures every pool
 * connection used during a store request has the correct RLS context.
 *
 * Lifecycle:
 *   acquire → SET ROLE + SET var (if ALS has market context) → query → release → RESET
 *   If RESET fails on release, the connection is destroyed (not returned dirty).
 */

import { assertInstanceScopedRecord, STATE_CHANGE_MARKET_REQUIRED } from "../modules/voucher/state-event-producer"
import { requireRuntimeInstanceId } from "./runtime-instance-identity"
import { AsyncLocalStorage } from "node:async_hooks";
import type { Knex } from "knex";

import { marketContextStorage, resolveRuntimeInstanceId } from "./market-context";
import { REFUND_INGRESS_RECOVERY_SQL } from "./payment/refund-ingress-recovery-sql";
import {
  isVerifiedOperatorAuthContext,
  type OperatorAuthContext,
} from "../middlewares/with-operator-auth";

const SAFE_ID_RE = /^[a-zA-Z0-9_-]+$/;
const RLS_MARKER = Symbol("__gp_rls_active");
export const GP_MARKET_SESSION_VAR = "app.gp_market_id";
export const GP_INSTANCE_SESSION_VAR = "app.gp_instance_id";
export const GP_OPERATOR_SCOPE_SESSION_VAR = "app.gp_operator_scope";
export const GP_ACTOR_SESSION_VAR = "app.gp_actor_id";
/** Role of the operator context (ADR-268): NOLOGIN, without BYPASSRLS. */
export const OPERATOR_CONTEXT_ROLE = "medusa_market_ops";
export const OPERATOR_SCOPE_GLOBAL = "global";

/**
 * v1.17.0 Story 3.2 (AD-78, ADR-268): the hook has EXACTLY three states.
 * A fourth ("admin mode", "no context") is forbidden — the gate
 * `platform-boot-guards/operator-context-carrier` compares this list.
 */
export const RLS_HOOK_STATES = Object.freeze([
  "market_context",
  "operator_context",
  "named_exception",
] as const);
export type RlsHookState = (typeof RLS_HOOK_STATES)[number];
const OPERATOR_MARKER = Symbol("__gp_rls_operator_active");

export type HookLogger = {
  warn?: (...args: unknown[]) => void;
  info?: (...args: unknown[]) => void;
  error?: (...args: unknown[]) => void;
};

export class RlsMarketContextRequiredError extends Error {
  readonly error_code = "GP_RLS_MARKET_CONTEXT_REQUIRED";

  constructor(
    reason:
      | "missing_market_context"
      | "invalid_market_id"
      | "missing_instance_id"
      | "invalid_instance_id"
      | "seller_lookup_query_not_allowed"
      | "invalid_operator_context"
  ) {
    super(`RLS connection acquisition denied: ${reason}`);
    this.name = "RlsMarketContextRequiredError";
  }
}

type QueryableConnection = {
  query: (sql: string, params?: unknown[]) => Promise<unknown>;
  end?: () => Promise<unknown> | unknown;
  [RLS_MARKER]?: boolean;
  [OPERATOR_MARKER]?: boolean;
  [LOOKUP_GUARD_MARKER]?: LookupGuardState;
};

const LOOKUP_GUARD_MARKER = Symbol("__gp_seller_lookup_guard");

type LookupGuardState = {
  originalQuery: QueryableConnection["query"];
  /** `query` was an own property (not the driver prototype's method). */
  ownQuery: boolean;
  denied: boolean;
  used: boolean;
};

/**
 * Restrict a named-exception connection to ONE query with exactly the fixed
 * text. Accepts both call shapes the drivers use: `query(text, params)` and
 * knex's `query({ text, values }, callback)`.
 */
function installFixedQueryGuard(
  connection: QueryableConnection,
  allowedSql: string | null
): void {
  const state: LookupGuardState = {
    originalQuery: connection.query,
    ownQuery: Object.prototype.hasOwnProperty.call(connection, "query"),
    denied: false,
    used: false,
  };
  connection[LOOKUP_GUARD_MARKER] = state;
  connection.query = function guardedQuery(
    this: unknown,
    ...args: unknown[]
  ): Promise<unknown> {
    const first = args[0] as { text?: unknown } | string | undefined;
    const text = typeof first === "string" ? first : first?.text;
    const callback = args.find((a) => typeof a === "function") as
      | ((err: unknown) => void)
      | undefined;
    if (state.used || allowedSql === null || text !== allowedSql) {
      state.denied = true;
      const error = new RlsMarketContextRequiredError(
        "seller_lookup_query_not_allowed"
      );
      if (callback) {
        callback(error);
        return undefined as unknown as Promise<unknown>;
      }
      return Promise.reject(error);
    }
    state.used = true;
    return (state.originalQuery as (...a: unknown[]) => Promise<unknown>).apply(
      connection,
      args
    );
  } as QueryableConnection["query"];
}

type PgClientLike = {
  acquireConnection: () => Promise<QueryableConnection>;
  releaseConnection: (connection: QueryableConnection) => Promise<void>;
  destroyRawConnection?: (connection: QueryableConnection) => Promise<unknown> | unknown;
};

type PgConnectionLike = {
  client?: PgClientLike | null;
};

let installedClients = new WeakSet<object>();
/**
 * v1.17.0 Story 3.1 fix round 3 (fail-closed): a pool whose observation start
 * failed AFTER the observation hook was installed. Its hook enforces again —
 * a context-less acquire is refused, never recorded and served bare.
 */
let revokedObservationClients = new WeakSet<object>();

export function revokeRlsObservationMode(pgConnection: { client?: unknown } | undefined): void {
  const client = pgConnection?.client;
  if (client && typeof client === "object") revokedObservationClients.add(client);
  observationModeActive = false;
}

function describeError(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/**
 * Znacznik Knexa (`connectionIsDisposed`): pula odrzuca taki zasob przy walidacji
 * i niszczy go wlasnym API (`destroy`), zwalniajac slot.
 */
const KNEX_DISPOSED_MARKER = "__knex__disposed";

/**
 * Story 8.7 (DW-15-370): zniszczenie polaczenia MUSI oddac slot puli. Samo
 * `destroyRawConnection` + `end` zamykalo gniazdo, ale zasob zostawal w puli
 * tarn jako "w uzyciu" - n odmow hooka wyczerpywalo pule `max = n` (zmierzone:
 * `KnexTimeoutError` przy odmowie n+1). Teraz polaczenie jest oznaczane jako
 * zuzyte, zamykane i ZWRACANE do puli, ktora przy walidacji niszczy je
 * wlasnym API i zwalnia slot.
 */
async function destroyConnection(
  client: PgClientLike,
  connection: QueryableConnection,
  logger: HookLogger | undefined,
  reason: string,
  releaseToPool: (connection: QueryableConnection) => Promise<void>
): Promise<void> {
  (connection as unknown as Record<string, unknown>)[KNEX_DISPOSED_MARKER] = reason;
  try {
    await client.destroyRawConnection?.(connection);
    await connection.end?.();
  } catch (error) {
    logger?.error?.(reason, { error: describeError(error) });
  }
  try {
    await releaseToPool(connection);
  } catch (error) {
    logger?.error?.(`${reason} (release to pool failed)`, { error: describeError(error) });
    throw error;
  }
}

/** Prefiks znacznika instalacji hooka w logu (`<marker> pid=<pid>`). */
export const RLS_POOL_HOOK_INSTALLED_MARKER = "RLS pool hook installed";

export function installRlsPoolHook(
  pgConnection: PgConnectionLike,
  logger?: HookLogger,
  options?: { observation?: RlsObservationModeGrant }
): void {
  const observation = options?.observation;
  if (observation !== undefined && !isGenuineObservationGrant(observation)) {
    // A hand-made grant is not a guard verdict: refuse, never observe (KU-53.9).
    throw new RlsObservationModeRefusedError("grant_not_from_guard");
  }
  const client = pgConnection?.client;
  if (!client || installedClients.has(client)) {
    return;
  }

  installedClients.add(client);
  // v1.17.0 Story 4.1 (fix r2): sygnał INSTALACJI hooka związany z procesem
  // (pid) — uprząż smoke odróżnia go od znacznika wyjątku odczytu rynku
  // sprzedawcy i od znacznika starego procesu w tym samym logu.
  logger?.info?.(`${RLS_POOL_HOOK_INSTALLED_MARKER} pid=${process.pid}`);
  if (observation) observationModeActive = true;
  const origAcquire = client.acquireConnection.bind(client);
  const origRelease = client.releaseConnection.bind(client);

  client.acquireConnection = async function (): Promise<QueryableConnection> {
    const connection = await origAcquire();
    const ctx = marketContextStorage.getStore();

    const operator = ctx?.market_id ? null : operatorContextStorage.getStore();
    if (operator) {
      // State 2 of 3 — operator context (ADR-268): rows WITHOUT a market of the
      // own instance, read by a person under `medusa_market_ops` (no BYPASSRLS).
      // Values were validated on entry (`runInOperatorContext`); re-checked here
      // so a forged ALS store cannot reach `set_config`.
      if (
        operator.kind !== "operator" ||
        !SAFE_ID_RE.test(operator.instance_id) ||
        !SAFE_ID_RE.test(operator.actor_id)
      ) {
        await destroyConnection(
          client,
          connection,
          logger,
          "RLS pool hook invalid operator context destroy failed",
          origRelease
        );
        throw new RlsMarketContextRequiredError("invalid_operator_context");
      }
      try {
        await connection.query(`SET ROLE ${OPERATOR_CONTEXT_ROLE}`);
        await connection.query(
          `SELECT set_config('${GP_INSTANCE_SESSION_VAR}', $1, false)`,
          [operator.instance_id]
        );
        await connection.query(
          `SELECT set_config('${GP_OPERATOR_SCOPE_SESSION_VAR}', $1, false)`,
          [OPERATOR_SCOPE_GLOBAL]
        );
        await connection.query(
          `SELECT set_config('${GP_ACTOR_SESSION_VAR}', $1, false)`,
          [operator.actor_id]
        );
        connection[OPERATOR_MARKER] = true;
      } catch (error) {
        logger?.error?.("RLS pool hook operator context acquire failed", {
          error: describeError(error),
        });
        await destroyConnection(
          client,
          connection,
          logger,
          "RLS pool hook operator context destroy failed",
          origRelease
        );
        throw error;
      }
      return connection;
    }

    const grant = ctx?.market_id ? null : consumeSellerMarketLookupGrant();
    if (grant) {
      // Named, one-shot exception (SELLER_MARKET_LOOKUP_EXCEPTION, ADR-241):
      // exactly one connection, under `SET ROLE medusa_store` like every other
      // hooked connection, that admits exactly ONE query whose text equals the
      // fixed `seller`-by-id read compiled in
      // `lookupSellerMarketIdWithoutMarketContext`. Any other query on it is
      // denied (`seller_lookup_query_not_allowed`) and the connection is
      // destroyed on release. No market variable is set.
      try {
        await connection.query("SET ROLE medusa_store");
      } catch (error) {
        logger?.error?.("RLS pool hook named exception SET ROLE failed", {
          exception: SELLER_MARKET_LOOKUP_EXCEPTION,
          error: describeError(error),
        });
        await destroyConnection(
          client,
          connection,
          logger,
          "RLS pool hook named exception destroy failed",
          origRelease
        );
        throw error;
      }
      installFixedQueryGuard(connection, grant.allowedSql);
      logger?.info?.(`RLS pool hook named exception exception=${grant.exception ?? SELLER_MARKET_LOOKUP_EXCEPTION}`, {
        exception: grant.exception ?? SELLER_MARKET_LOOKUP_EXCEPTION,
      });
      return connection;
    }

    if (!ctx?.market_id && observation && !revokedObservationClients.has(client)) {
      // v1.17.0 Story 3.1 (AD-53 rule 2): observation mode RECORDS the
      // context-less acquisition instead of refusing it. The connection runs
      // without SET ROLE / market variable, exactly as without the hook — this
      // is only reachable through a grant from `assertRlsObservationModeAllowed`
      // (a *_test database with a positive `live` stack marker AND the explicit
      // env flag), so it is not a fourth "works without RLS" path (NFR-3).
      observation.recorder.record(describeObservedAcquisition());
      return connection;
    }

    if (!ctx?.market_id) {
      logger?.error?.("RLS pool hook acquire denied", {
        error_code: "GP_RLS_MARKET_CONTEXT_REQUIRED",
        reason: "missing_market_context",
      });
      await destroyConnection(
        client,
        connection,
        logger,
        "RLS pool hook missing-context destroy failed",
        origRelease
      );
      throw new RlsMarketContextRequiredError("missing_market_context");
    }

    if (!SAFE_ID_RE.test(ctx.market_id)) {
      logger?.error?.("RLS pool hook acquire denied", {
        error_code: "GP_RLS_MARKET_CONTEXT_REQUIRED",
        reason: "invalid_market_id",
        market_id: ctx.market_id,
      });
      await destroyConnection(
        client,
        connection,
        logger,
        "RLS pool hook invalid-context destroy failed",
        origRelease
      );
      throw new RlsMarketContextRequiredError("invalid_market_id");
    }

    if (!ctx.instance_id) {
      logger?.error?.("RLS pool hook acquire denied", {
        error_code: "GP_RLS_MARKET_CONTEXT_REQUIRED",
        reason: "missing_instance_id",
        market_id: ctx.market_id,
      });
      await destroyConnection(
        client,
        connection,
        logger,
        "RLS pool hook missing-instance destroy failed",
        origRelease
      );
      throw new RlsMarketContextRequiredError("missing_instance_id");
    }

    if (!SAFE_ID_RE.test(ctx.instance_id)) {
      logger?.error?.("RLS pool hook acquire denied", {
        error_code: "GP_RLS_MARKET_CONTEXT_REQUIRED",
        reason: "invalid_instance_id",
        instance_id: ctx.instance_id,
      });
      await destroyConnection(
        client,
        connection,
        logger,
        "RLS pool hook invalid-instance destroy failed",
        origRelease
      );
      throw new RlsMarketContextRequiredError("invalid_instance_id");
    }

    try {
      await connection.query("SET ROLE medusa_store");
      await connection.query(
        `SELECT set_config('${GP_MARKET_SESSION_VAR}', $1, false)`,
        [ctx.market_id]
      );
      await connection.query(
        `SELECT set_config('${GP_INSTANCE_SESSION_VAR}', $1, false)`,
        [ctx.instance_id]
      );
      connection[RLS_MARKER] = true;
    } catch (error) {
      logger?.error?.("RLS pool hook acquire failed", {
        market_id: ctx.market_id,
        error: describeError(error),
      });

      try {
        await connection.query(`RESET ${GP_MARKET_SESSION_VAR}`);
      } catch {
        // ignore best-effort cleanup and destroy the connection below
      }

      try {
        await connection.query(`RESET ${GP_INSTANCE_SESSION_VAR}`);
      } catch {
        // ignore best-effort cleanup and destroy the connection below
      }

      try {
        await connection.query("RESET ROLE");
      } catch {
        // ignore best-effort cleanup and destroy the connection below
      }

      await destroyConnection(
        client,
        connection,
        logger,
        "RLS pool hook acquire destroy failed",
        origRelease
      );
      throw error;
    }

    return connection;
  };

  client.releaseConnection = async function (
    connection: QueryableConnection
  ): Promise<void> {
    const guard = connection[LOOKUP_GUARD_MARKER];
    if (guard) {
      // Named-exception connection: restore the driver's query, drop the role.
      // A refused query marks it dirty — destroy it instead of pooling it.
      if (guard.ownQuery) connection.query = guard.originalQuery;
      else delete (connection as { query?: unknown }).query;
      delete connection[LOOKUP_GUARD_MARKER];
      let clean = !guard.denied;
      if (clean) {
        try {
          await connection.query("RESET ROLE");
        } catch (error) {
          logger?.error?.("RLS pool hook named exception cleanup failed", {
            error: describeError(error),
          });
          clean = false;
        }
      }
      if (!clean) {
        await destroyConnection(
          client,
          connection,
          logger,
          "RLS pool hook named exception destroy failed",
          origRelease
        );
        return;
      }
      return origRelease(connection);
    }
    if (connection[OPERATOR_MARKER]) {
      delete connection[OPERATOR_MARKER];
      try {
        await connection.query(`RESET ${GP_ACTOR_SESSION_VAR}`);
        await connection.query(`RESET ${GP_OPERATOR_SCOPE_SESSION_VAR}`);
        await connection.query(`RESET ${GP_INSTANCE_SESSION_VAR}`);
        await connection.query("RESET ROLE");
      } catch (error) {
        logger?.error?.("RLS pool hook operator context release cleanup failed", {
          error: describeError(error),
        });
        await destroyConnection(
          client,
          connection,
          logger,
          "RLS pool hook operator context release destroy failed",
          origRelease
        );
        return;
      }
      return origRelease(connection);
    }
    if (connection[RLS_MARKER]) {
      try {
        await connection.query(`RESET ${GP_MARKET_SESSION_VAR}`);
        await connection.query(`RESET ${GP_INSTANCE_SESSION_VAR}`);
        await connection.query("RESET ROLE");
      } catch (error) {
        logger?.error?.("RLS pool hook release cleanup failed", {
          error: describeError(error),
        });
        // Connection is dirty — destroy instead of returning to pool
        await destroyConnection(
          client,
          connection,
          logger,
          "RLS pool hook release destroy failed",
          origRelease
        );
        delete connection[RLS_MARKER];
        return;
      }
      delete connection[RLS_MARKER];
    }
    return origRelease(connection);
  };
}

/**
 * Story 8.7 (DW-15-374): czy hook jest zainstalowany na kliencie tego
 * `PG_CONNECTION` — powierzchnie asynchroniczne przechodzą wtedy na wykonanie
 * per rynek (bez kontekstu rynku hook odmawia acquire).
 */
export function isRlsPoolHookInstalled(pgConnection: PgConnectionLike | null | undefined): boolean {
  const client = pgConnection?.client;
  return !!client && installedClients.has(client);
}

/**
 * v1.17.0 Story 3.2 (AD-78, ADR-268) — the operator context, state 2 of 3.
 *
 * Closed entry: the ONLY caller in production code is
 * `api/middlewares/operator.ts` (`runOperatorRoute`), i.e. a route of class
 * `operator` mounted after `operatorAuthMiddleware`. The actor is a PERSON: the
 * context requires the frozen `operatorAuth` emitted by that middleware
 * (`isVerifiedOperatorAuthContext`) — a job/subscriber has none and is denied.
 * Every entry writes an audit record (actor, route, time, instance) BEFORE the
 * work runs; a failing audit denies the entry (KU-78.6).
 * Narrow scope (AA-3): rows of a market go through the market context
 * (`runInSingleMarketContext`), which takes precedence when nested.
 */
export type OperatorContextAuditEntry = {
  event: "operator_context_entry";
  actor_id: string;
  route: string;
  at: string;
  instance_id: string;
};

export type OperatorContextAuditSink = (
  entry: OperatorContextAuditEntry
) => Promise<void> | void;

type OperatorContextState = {
  kind: "operator";
  instance_id: string;
  actor_id: string;
  route: string;
};

const operatorContextStorage = new AsyncLocalStorage<OperatorContextState>();

export class OperatorContextDeniedError extends Error {
  readonly error_code = "GP_OPERATOR_CONTEXT_DENIED";

  constructor(
    readonly reason:
      | "operator_auth_not_verified"
      | "actor_not_a_person"
      | "invalid_actor_id"
      | "invalid_instance_id"
      | "missing_route"
      | "missing_audit_sink"
      | "audit_write_failed"
      | "nested_in_market_context"
  ) {
    super(`Operator context denied: ${reason}`);
    this.name = "OperatorContextDeniedError";
  }
}

export type OperatorContextEntry = {
  operatorAuth: OperatorAuthContext | undefined | null;
  route: string;
  instanceId: string | null | undefined;
  audit: OperatorContextAuditSink;
  now?: () => Date;
};

export async function runInOperatorContext<T>(
  entry: OperatorContextEntry,
  fn: () => Promise<T>
): Promise<T> {
  const auth = entry?.operatorAuth;
  if (!isVerifiedOperatorAuthContext(auth)) {
    throw new OperatorContextDeniedError("operator_auth_not_verified");
  }
  if (auth.actor_type !== "user") {
    throw new OperatorContextDeniedError("actor_not_a_person");
  }
  if (!SAFE_ID_RE.test(auth.actor_id ?? "")) {
    throw new OperatorContextDeniedError("invalid_actor_id");
  }
  const instanceId = entry.instanceId ?? "";
  if (!SAFE_ID_RE.test(instanceId)) {
    throw new OperatorContextDeniedError("invalid_instance_id");
  }
  if (!entry.route) {
    throw new OperatorContextDeniedError("missing_route");
  }
  if (typeof entry.audit !== "function") {
    throw new OperatorContextDeniedError("missing_audit_sink");
  }
  if (marketContextStorage.getStore()?.market_id) {
    throw new OperatorContextDeniedError("nested_in_market_context");
  }
  const auditEntry: OperatorContextAuditEntry = {
    event: "operator_context_entry",
    actor_id: auth.actor_id,
    route: entry.route,
    at: (entry.now ?? (() => new Date()))().toISOString(),
    instance_id: instanceId,
  };
  try {
    await entry.audit(auditEntry);
  } catch {
    throw new OperatorContextDeniedError("audit_write_failed");
  }
  const state: OperatorContextState = {
    kind: "operator",
    instance_id: instanceId,
    actor_id: auth.actor_id,
    route: entry.route,
  };
  return operatorContextStorage.run(state, async () => await fn());
}

/** Current hook state for the async scope (diagnostics and tests). */
export function currentRlsHookState(): RlsHookState | null {
  if (marketContextStorage.getStore()?.market_id) return "market_context";
  if (operatorContextStorage.getStore()) return "operator_context";
  const grant = sellerMarketLookupStorage.getStore();
  if (grant && grant.remaining > 0) return "named_exception";
  return null;
}

/** Reset installed flag — for testing only */
export function _resetRlsPoolHook(): void {
  installedClients = new WeakSet<object>();
  revokedObservationClients = new WeakSet<object>();
  observationModeActive = false;
}

/**
 * Named exception to the 11.1 boundary ("no connection without market context"),
 * Story 5.4 fix (DW-15-300). The market of an authenticated `/vendor/*` seller is
 * stored on the seller row itself, so it cannot be read INSIDE a market context
 * that does not exist yet. The exception is deliberately narrow:
 *   - it is NOT a general "run without context" scope — the only entry point is
 *     `lookupSellerMarketIdWithoutMarketContext`, which runs ONE fixed query
 *     (`seller.metadata->'gp'->>'market_id'` WHERE `id = $sellerId`);
 *   - the grant is one-shot: it admits a single connection acquisition and is
 *     consumed by it; any further acquisition in the same async scope is denied
 *     as before (`missing_market_context`);
 *   - the granted connection admits ONE query whose text equals the compiled
 *     fixed read (`allowedSql`); any other text — or a second query — is denied
 *     (`seller_lookup_query_not_allowed`) and the connection is destroyed
 *     (Story 5.4 fix round 2, R-13);
 *   - the connection runs under `SET ROLE medusa_store` like every hooked
 *     connection, so the read has the runtime role's grants, not the login's;
 *   - inside an existing market context it is never consulted.
 */
export const SELLER_MARKET_LOOKUP_EXCEPTION = "seller_market_lookup";

type SellerMarketLookupGrant = {
  remaining: number;
  allowedSql: string | null;
  /** Name of the named exception the grant belongs to (logged on acquire). */
  exception?: string;
};
const sellerMarketLookupStorage = new AsyncLocalStorage<SellerMarketLookupGrant>();

function consumeSellerMarketLookupGrant(): SellerMarketLookupGrant | null {
  const grant = sellerMarketLookupStorage.getStore();
  if (!grant || grant.remaining <= 0) return null;
  grant.remaining -= 1;
  return grant;
}

/**
 * The single fixed read the exception admits. Exported so the guard's
 * allowed text can be asserted in tests; it is NOT an extension point.
 */
export const SELLER_MARKET_LOOKUP_SELECT = "metadata->'gp'->>'market_id' as market_id";

type SellerLookupQuery = Promise<{ market_id?: string | null } | undefined> & {
  toSQL?: () => { toNative: () => { sql: string } };
};

type SellerLookupKnex = {
  (table: string): {
    select: (...args: unknown[]) => {
      where: (column: string, value: string) => {
        first: () => SellerLookupQuery;
      };
    };
  };
  raw: (sql: string) => unknown;
};

export async function lookupSellerMarketIdWithoutMarketContext(
  db: SellerLookupKnex,
  sellerId: string
): Promise<string | null> {
  const query = db("seller")
    .select(db.raw(SELLER_MARKET_LOOKUP_SELECT))
    .where("id", sellerId)
    .first();
  // The guard compares the driver-level text with THIS compiled text; a builder
  // that cannot compile (no `toSQL`) gets `null`, i.e. every query is denied.
  const allowedSql =
    typeof query.toSQL === "function" ? query.toSQL().toNative().sql : null;
  const grant: SellerMarketLookupGrant = { remaining: 1, allowedSql };
  // `async` + `await` INSIDE run(): a Knex builder executes on `.then`, so it
  // must be awaited within the grant scope, not after it.
  const row = await sellerMarketLookupStorage.run(grant, async () => await query);
  grant.remaining = 0;
  return row?.market_id ?? null;
}

/**
 * Story 8.7 fix round 2 (R-1, ADR-250) — second named one-shot exception:
 * the sales-channel -> market map read by `MarketContextCache`.
 *
 * The cache IS the source of the market context of every `/store/*` request
 * (publishable key -> sales channel -> market), so its read cannot run inside a
 * market context. Measured on the live gp-test stack 2026-11-18: with the hook
 * installed, `MarketContextCache.loadFromDb` was denied
 * (`missing_market_context`) and EVERY `/store/*` request answered 500.
 * The exception has the same shape as `SELLER_MARKET_LOOKUP_EXCEPTION`:
 *   - one connection, under `SET ROLE medusa_store`, no market variable set;
 *   - that connection admits exactly ONE query whose text equals
 *     `SALES_CHANNEL_MARKET_MAP_SQL`; any other text is denied and the
 *     connection is destroyed on release;
 *   - inside an existing market context it is never consulted.
 */
export const SALES_CHANNEL_MARKET_MAP_EXCEPTION = "sales_channel_market_map";

export const SALES_CHANNEL_MARKET_MAP_SQL =
  "SELECT id, metadata->>'gp_market_id' AS market_id FROM sales_channel WHERE metadata->>'gp_market_id' IS NOT NULL";

type RawQueryable = { raw: (sql: string) => unknown };

export async function readSalesChannelMarketMapWithoutMarketContext(
  db: RawQueryable
): Promise<Array<{ id: string; market_id: string | null }>> {
  const grant: SellerMarketLookupGrant = {
    remaining: 1,
    allowedSql: SALES_CHANNEL_MARKET_MAP_SQL,
    exception: SALES_CHANNEL_MARKET_MAP_EXCEPTION,
  };
  const result = (await sellerMarketLookupStorage.run(
    grant,
    async () => await db.raw(SALES_CHANNEL_MARKET_MAP_SQL)
  )) as { rows?: Array<{ id: string; market_id: string | null }> } | undefined;
  grant.remaining = 0;
  return result?.rows ?? [];
}

/**
 * Story 8.7 fix round 2 (R-1) — third read of the same class: publishable key
 * -> sales channels. It is the FIRST step of `/store/*` market resolution
 * (key -> channel -> market), so it cannot run inside a market context either.
 * Measured live: after the first request installed the hook, every further
 * `/store/*` request with an uncached key was denied (`missing_market_context`).
 * One fixed parameterised query; the guard compares the compiled driver text.
 */
export const PUBLISHABLE_KEY_SALES_CHANNELS_EXCEPTION = "publishable_key_sales_channels";

export const PUBLISHABLE_KEY_SALES_CHANNELS_SQL =
  "SELECT k.id, k.revoked_at, l.sales_channel_id FROM api_key k LEFT JOIN publishable_api_key_sales_channel l ON l.publishable_key_id = k.id AND l.deleted_at IS NULL WHERE k.token = ? AND k.type = 'publishable' AND k.deleted_at IS NULL";

type RawWithBindings = {
  raw: (sql: string, bindings?: unknown[]) => unknown;
};

export async function readPublishableKeySalesChannelsWithoutMarketContext(
  db: RawWithBindings,
  token: string
): Promise<Array<{ id: string; revoked_at: string | Date | null; sales_channel_id: string | null }>> {
  const builder = db.raw(PUBLISHABLE_KEY_SALES_CHANNELS_SQL, [token]) as {
    toSQL?: () => { toNative: () => { sql: string } };
  } & PromiseLike<unknown>;
  // A builder that cannot compile gets `null`: every query is denied (fail-closed).
  const allowedSql =
    typeof builder.toSQL === "function" ? builder.toSQL().toNative().sql : null;
  const grant: SellerMarketLookupGrant = {
    remaining: 1,
    allowedSql,
    exception: PUBLISHABLE_KEY_SALES_CHANNELS_EXCEPTION,
  };
  const result = (await sellerMarketLookupStorage.run(grant, async () => await builder)) as
    | { rows?: Array<{ id: string; revoked_at: string | Date | null; sales_channel_id: string | null }> }
    | undefined;
  grant.remaining = 0;
  return result?.rows ?? [];
}

/**
 * v1.17.0 Story 3.3 (AD-79, ADR-253 pkt 1 (b)) — named one-shot exception:
 * the market assignments of an admin actor, read by the `/admin/*` core
 * middleware (`api/middlewares/admin-core.ts`) BEFORE a market context exists
 * (the market of the request is what this read verifies). Same shape as the
 * exceptions above: one connection per read, `SET ROLE medusa_store`, ONE
 * query whose driver text equals the fixed SQL, any other text denied.
 * Two fixed reads, each its own one-shot grant: super-admin capability and
 * the per-market grant. A failed read is `false` (fail-closed).
 */
export const ADMIN_MARKET_ASSIGNMENT_EXCEPTION = "admin_market_assignment";

export const ADMIN_SUPER_ADMIN_GRANT_SQL =
  "SELECT 1 AS granted FROM admin_capability_grants WHERE actor_id = ? AND capability = '__super_admin__' AND revoked_at IS NULL LIMIT 1";

export const ADMIN_MARKET_GRANT_SQL =
  "SELECT 1 AS granted FROM admin_market_grants WHERE admin_user_id = ? AND market_id = ? AND revoked_at IS NULL LIMIT 1";

export type AdminMarketAssignment = { is_super_admin: boolean; has_market_grant: boolean };

type FixedReadBuilder = PromiseLike<unknown> & {
  toSQL?: () => { toNative: () => { sql: string } };
};

async function runFixedBuilderWithoutMarketContext(builder: FixedReadBuilder, exception: string): Promise<unknown> {
  const allowedSql = typeof builder.toSQL === "function" ? builder.toSQL().toNative().sql : null;
  const grant: SellerMarketLookupGrant = { remaining: 1, allowedSql, exception };
  try {
    return await sellerMarketLookupStorage.run(grant, async () => await builder);
  } finally {
    grant.remaining = 0;
  }
}

/** Only active grants of the bound actor; callers cannot supply a query. */
export async function readActiveAdminCapabilityGrantsWithoutMarketContext(
  db: Knex, actorId: string, capability?: string
): Promise<Array<{ capability: string }>> {
  let builder = db("admin_capability_grants").select("capability")
    .where("actor_id", actorId);
  if (capability !== undefined) builder = builder.whereIn("capability", [capability, "__super_admin__"]);
  builder = builder.whereNull("revoked_at");
  if (capability !== undefined) builder = builder.limit(1);
  return await runFixedBuilderWithoutMarketContext(builder, ADMIN_MARKET_ASSIGNMENT_EXCEPTION) as Array<{ capability: string }>;
}

export async function readActiveAdminMarketGrantWithoutMarketContext(
  db: Knex, actorId: string, marketId: string
): Promise<boolean> {
  const builder = db("admin_market_grants").select("admin_user_id")
    .where("admin_user_id", actorId).where("market_id", marketId)
    .whereNull("revoked_at").limit(1);
  const rows = await runFixedBuilderWithoutMarketContext(builder, ADMIN_MARKET_ASSIGNMENT_EXCEPTION) as unknown[];
  return rows.length > 0;
}

export const AUTH_USER_RBAC_ROLES_LOOKUP_EXCEPTION = "auth_user_rbac_roles_lookup";
export const AUTH_USER_RBAC_ROLES_SQL =
  'SELECT r.id FROM "user" u JOIN user_rbac_role l ON l.user_id = u.id ' +
  'JOIN rbac_role r ON r.id = l.rbac_role_id WHERE u.id = ? ' +
  'AND u.deleted_at IS NULL AND l.deleted_at IS NULL AND r.deleted_at IS NULL';

/** The authenticated identity supplies userId, never request body or a graph filter. */
export async function readAuthUserRbacRolesWithoutMarketContext(db: RawWithBindings, userId: string): Promise<string[] | null> {
  try {
    const builder = db.raw(AUTH_USER_RBAC_ROLES_SQL, [userId]) as FixedReadBuilder;
    const result = await runFixedBuilderWithoutMarketContext(builder, AUTH_USER_RBAC_ROLES_LOOKUP_EXCEPTION) as
      { rows?: Array<{ id?: unknown }> } | null | undefined;
    if (!Array.isArray(result?.rows) || result.rows.some(row => !row || typeof row.id !== "string")) return null;
    return result.rows.map(row => row.id as string);
  } catch {
    // Authentication must fail even if preparation/compilation fails before acquire.
    return null;
  }
}


async function runFixedReadWithoutMarketContext(
  db: RawWithBindings,
  sql: string,
  bindings: unknown[],
  exception: string
): Promise<Array<Record<string, unknown>> | null> {
  const builder = db.raw(sql, bindings) as {
    toSQL?: () => { toNative: () => { sql: string } };
  } & PromiseLike<unknown>;
  const allowedSql =
    typeof builder.toSQL === "function" ? builder.toSQL().toNative().sql : null;
  const grant: SellerMarketLookupGrant = { remaining: 1, allowedSql, exception };
  try {
    const result = (await sellerMarketLookupStorage.run(grant, async () => await builder)) as
      | { rows?: Array<Record<string, unknown>> }
      | Array<Record<string, unknown>>
      | undefined;
    if (Array.isArray(result)) return result;
    return result?.rows ?? [];
  } catch {
    return null;
  } finally {
    grant.remaining = 0;
  }
}

/** ADR-276 P3: wyłącznie sprawdzenie uprawnienia instancyjnego. */
export async function readAdminSuperAdminWithoutMarketContext(db: RawWithBindings, actorId: string): Promise<boolean> {
  try {
    const rows = await runFixedReadWithoutMarketContext(
      db, ADMIN_SUPER_ADMIN_GRANT_SQL, [actorId], ADMIN_MARKET_ASSIGNMENT_EXCEPTION
    );
    return Array.isArray(rows) && rows.length > 0;
  } catch {
    return false;
  }
}

export async function readAdminMarketAssignmentWithoutMarketContext(
  db: RawWithBindings,
  actorId: string,
  marketId: string
): Promise<AdminMarketAssignment> {
  const sup = await runFixedReadWithoutMarketContext(
    db, ADMIN_SUPER_ADMIN_GRANT_SQL, [actorId], ADMIN_MARKET_ASSIGNMENT_EXCEPTION
  );
  const isSuperAdmin = Array.isArray(sup) && sup.length > 0;
  if (isSuperAdmin) return { is_super_admin: true, has_market_grant: false };
  const grant = await runFixedReadWithoutMarketContext(
    db, ADMIN_MARKET_GRANT_SQL, [actorId, marketId], ADMIN_MARKET_ASSIGNMENT_EXCEPTION
  );
  return { is_super_admin: false, has_market_grant: Array.isArray(grant) && grant.length > 0 };
}

/** ADR-253 1(c): one connection, one fixed identity read, no marketless ORM scope. */
export const AUTH_IDENTITY_LOOKUP_EXCEPTION = "auth_identity_lookup";
export const AUTH_IDENTITY_LOOKUP_SQL =
  "SELECT a.id, a.app_metadata, jsonb_agg(jsonb_build_object('id', p.id, 'provider', p.provider, 'entity_id', p.entity_id, 'provider_metadata', p.provider_metadata, 'user_metadata', p.user_metadata)) AS provider_identities " +
  "FROM auth_identity a JOIN provider_identity p ON p.auth_identity_id = a.id " +
  "WHERE p.entity_id = ? AND p.provider = ? AND a.deleted_at IS NULL AND p.deleted_at IS NULL " +
  "GROUP BY a.id, a.app_metadata LIMIT 2";

export async function readAuthIdentityWithoutMarketContext(db: RawWithBindings, entityId: string, provider: string) {
  const rows = await runFixedReadWithoutMarketContext(
    db, AUTH_IDENTITY_LOOKUP_SQL, [entityId, provider], AUTH_IDENTITY_LOOKUP_EXCEPTION
  );
  // No error/empty/multiple result can be interpreted as a successful login.
  if (!rows || rows.length !== 1) return null;
  return rows[0];
}

/** ADR-253 1(d): one fixed read of active secret candidates, never the raw token. */
export const AUTH_SECRET_API_KEY_LOOKUP_EXCEPTION = "auth_secret_api_key_lookup";
export const AUTH_SECRET_API_KEY_LOOKUP_SQL =
  "SELECT id, token, salt FROM api_key WHERE type = 'secret' AND redacted = ? " +
  "AND deleted_at IS NULL AND (revoked_at IS NULL OR revoked_at > CURRENT_TIMESTAMP)";

export async function readAuthSecretApiKeysWithoutMarketContext(db: RawWithBindings, redacted: string) {
  try {
    return await runFixedReadWithoutMarketContext(
      db, AUTH_SECRET_API_KEY_LOOKUP_SQL, [redacted], AUTH_SECRET_API_KEY_LOOKUP_EXCEPTION
    );
  } catch {
    return null;
  }
}

// ---------------------------------------------------------------------------
// v1.17.0 Story 3.1 (FR-2, AD-53 rule 2, ADR-251, DW-15-382): observation mode.
// ---------------------------------------------------------------------------

import { RLS_OBSERVATION_MODE_ENV, RLS_OBSERVATION_OUT_ENV } from "./rls-observation-env";
export { RLS_OBSERVATION_MODE_ENV, RLS_OBSERVATION_OUT_ENV, isRlsObservationModeRequested } from "./rls-observation-env";
/** Refusal code of KU-53.9 (observation mode outside a marked `*_test` database). */
export const RLS_OBSERVATION_MODE_REFUSED = "GP_RLS_OBSERVATION_MODE_REFUSED";
/** The only `gp_meta.stack_marker.stack_role` value observation mode accepts (AD-76). */
export const OBSERVATION_STACK_ROLE = "live";
export const OBSERVATION_FRAGMENT_SCHEMA = "gp.sm1.population-fragment/1";

export type RlsObservationRefusalReason =
  | "flag_missing"
  | "database_not_test"
  | "stack_marker_missing"
  | "stack_role_not_live"
  | "stack_marker_unreadable"
  | "observation_out_missing"
  | "grant_not_from_guard";

export class RlsObservationModeRefusedError extends Error {
  readonly error_code = RLS_OBSERVATION_MODE_REFUSED;
  readonly control = "KU-53.9";

  constructor(readonly reason: RlsObservationRefusalReason) {
    super(`RLS observation mode start REFUSED [${RLS_OBSERVATION_MODE_REFUSED}] (KU-53.9): ${reason}`);
    this.name = "RlsObservationModeRefusedError";
  }
}

export type ObservationGuardInput = {
  env: Record<string, string | undefined>;
  /** `current_database()` of the pool; null = unreadable. */
  databaseName: string | null;
  /** `gp_meta.stack_marker.stack_role`; null = no marker row/schema. */
  stackRole: string | null;
  /** The marker read itself failed (not "absent"). */
  markerUnreadable?: boolean;
};

/** Pure verdict of the KU-53.9 guard. Every condition is required. */
export function evaluateRlsObservationModeGuard(
  input: ObservationGuardInput
): { allowed: true } | { allowed: false; reason: RlsObservationRefusalReason } {
  if (input.env[RLS_OBSERVATION_MODE_ENV] !== "1") return { allowed: false, reason: "flag_missing" };
  if (!input.databaseName || !/_test$/.test(input.databaseName)) {
    return { allowed: false, reason: "database_not_test" };
  }
  if (input.markerUnreadable) return { allowed: false, reason: "stack_marker_unreadable" };
  if (input.stackRole === null || input.stackRole === undefined) {
    return { allowed: false, reason: "stack_marker_missing" };
  }
  if (input.stackRole !== OBSERVATION_STACK_ROLE) return { allowed: false, reason: "stack_role_not_live" };
  if (!input.env[RLS_OBSERVATION_OUT_ENV]) return { allowed: false, reason: "observation_out_missing" };
  return { allowed: true };
}

export type ObservedAcquisition = {
  surface: string;
  caller: string;
  process_mode: string;
};

/** Name of the route / job / subscriber currently running (set by its carrier). */
const observedSurfaceStorage = new AsyncLocalStorage<string>();

export function runWithObservedSurface<T>(surface: string, fn: () => T): T {
  return observedSurfaceStorage.run(surface, fn);
}

function describeObservedAcquisition(): ObservedAcquisition {
  const frames = (new Error().stack ?? "").split("\n").slice(1).map((l) => l.trim());
  const caller =
    frames.find(
      (f) => f.startsWith("at ") && !/lib[\\/]rls-pool-hook\.[cm]?[tj]s/.test(f) && !f.includes("node:internal")
    ) ?? frames[0] ?? "unknown";
  return {
    surface: observedSurfaceStorage.getStore() ?? "unknown",
    caller: caller.replace(/^at /, ""),
    process_mode: process.env.MEDUSA_WORKER_MODE || "shared",
  };
}

export type ObservationSurfaceEntry = {
  name: string;
  class: "observation";
  disposition: { kind: "pending"; assigned_to: string };
  source: "observation";
  detail: { callers: string[]; process_modes: string[]; count: number };
};

export type ObservationFragment = {
  schema: typeof OBSERVATION_FRAGMENT_SCHEMA;
  fragment: string;
  owner_story: string;
  class: "observation";
  surfaces: ObservationSurfaceEntry[];
  meta: { producer: "rls-pool-hook observation mode"; database: string | null };
};

/** Collects context-less acquisitions; deterministic fragment (sorted, deduplicated). */
export class RlsObservationRecorder {
  private readonly entries = new Map<string, { callers: Set<string>; modes: Set<string>; count: number }>();

  constructor(
    private readonly sink?: (fragment: ObservationFragment) => void,
    private readonly database: string | null = null,
    private readonly fragmentName = "observation"
  ) {}

  record(acq: ObservedAcquisition): void {
    const e = this.entries.get(acq.surface) ?? { callers: new Set(), modes: new Set(), count: 0 };
    e.callers.add(acq.caller);
    e.modes.add(acq.process_mode);
    e.count += 1;
    this.entries.set(acq.surface, e);
    this.sink?.(this.toFragment());
  }

  toFragment(): ObservationFragment {
    const surfaces = [...this.entries.keys()].sort().map((name) => {
      const e = this.entries.get(name)!;
      return {
        name,
        class: "observation" as const,
        disposition: { kind: "pending" as const, assigned_to: "3.3" },
        source: "observation" as const,
        detail: { callers: [...e.callers].sort(), process_modes: [...e.modes].sort(), count: e.count },
      };
    });
    return {
      schema: OBSERVATION_FRAGMENT_SCHEMA,
      fragment: this.fragmentName,
      owner_story: "3.1",
      class: "observation",
      surfaces,
      meta: { producer: "rls-pool-hook observation mode", database: this.database },
    };
  }
}

let observationModeActive = false;

/** True only after a hook was installed with a genuine observation grant. */
export function isRlsObservationModeActive(): boolean {
  return observationModeActive;
}

const OBSERVATION_GRANT_BRAND = new WeakSet<object>();

export type RlsObservationModeGrant = {
  readonly recorder: RlsObservationRecorder;
  readonly database: string;
};

function isGenuineObservationGrant(grant: unknown): grant is RlsObservationModeGrant {
  return typeof grant === "object" && grant !== null && OBSERVATION_GRANT_BRAND.has(grant);
}

type MarkerQueryable = (sql: string) => Promise<{ rows?: Array<Record<string, unknown>> } | undefined>;

/**
 * KU-53.9: reads `current_database()` and `gp_meta.stack_marker.stack_role`
 * BEFORE the hook is installed and returns the only object that unlocks
 * observation mode. Any missing condition throws `RlsObservationModeRefusedError`.
 */
export async function assertRlsObservationModeAllowed(
  query: MarkerQueryable,
  env: Record<string, string | undefined>,
  recorder: RlsObservationRecorder
): Promise<RlsObservationModeGrant> {
  if (env[RLS_OBSERVATION_MODE_ENV] !== "1") throw new RlsObservationModeRefusedError("flag_missing");
  let databaseName: string | null = null;
  let stackRole: string | null = null;
  let markerUnreadable = false;
  try {
    const db = await query("SELECT current_database() AS name");
    databaseName = (db?.rows?.[0]?.name as string | undefined) ?? null;
  } catch {
    databaseName = null;
  }
  try {
    const r = await query("SELECT stack_role FROM gp_meta.stack_marker WHERE singleton");
    stackRole = (r?.rows?.[0]?.stack_role as string | undefined) ?? null;
  } catch (error) {
    const code = (error as { code?: string } | null)?.code;
    if (code === "42P01" || code === "3F000") stackRole = null;
    else markerUnreadable = true;
  }
  const verdict = evaluateRlsObservationModeGuard({ env, databaseName, stackRole, markerUnreadable });
  if (!verdict.allowed) throw new RlsObservationModeRefusedError(verdict.reason);
  const grant: RlsObservationModeGrant = Object.freeze({ recorder, database: databaseName as string });
  OBSERVATION_GRANT_BRAND.add(grant);
  return grant;
}


export const STATE_CHANGE_REFUSAL_EXCEPTION = "state_change_market_refusal" as const
export const STATE_CHANGE_REFUSAL_SQL =
  "WITH scope AS MATERIALIZED (SELECT set_config('app.gp_instance_id', ?, true)) " +
  "INSERT INTO instance_state_event_record (id, instance_id, entitlement_id, event_type, record, occurred_at) " +
  "SELECT ?, ?, ?, ?, ?::jsonb, ?::timestamptz FROM scope ON CONFLICT (id) DO NOTHING RETURNING id"

/** ADR-278: a fixed append-only refusal; never an operator context or a generic SQL grant. */
export async function writeStateChangeRefusalWithoutMarketContext(
  db: RawWithBindings,
  record: import("../modules/voucher/state-event-producer").InstanceScopedRecord
): Promise<boolean> {
  // This entry only permits refusal events, never payment audit or a business effect.
  assertInstanceScopedRecord(record)
  if (!record.event_type.endsWith("_refused_without_market") || record.payload.error_code !== STATE_CHANGE_MARKET_REQUIRED
      || !SAFE_ID_RE.test(record.scope.instance_id) || record.scope.market_id !== null
      || record.scope.instance_id !== requireRuntimeInstanceId("state_change_market_refusal")) {
    throw new Error("GP_STATE_CHANGE_REFUSAL_INVALID")
  }
  const builder = db.raw(STATE_CHANGE_REFUSAL_SQL, [record.scope.instance_id,
    `instance:${record.scope.instance_id}:${record.idempotency_key}`, record.scope.instance_id,
    record.entitlement_id, record.event_type, JSON.stringify(record), record.occurred_at]) as FixedReadBuilder
  const result = await runFixedBuilderWithoutMarketContext(builder, STATE_CHANGE_REFUSAL_EXCEPTION) as
    { rowCount?: number | null; rows?: unknown[] } | undefined
  const inserted = result?.rowCount ?? result?.rows?.length
  if (inserted !== 0 && inserted !== 1) throw new Error("GP_INSTANCE_RECORD_RESULT_MISSING")
  return inserted === 1
}

/** ADR-253 §3: stały INSERT-only DLQ + alarm. Nie udziela grantu odczytu rynku. */
export async function writeStripeRefundRecoveryWithoutMarketContext(
  db: RawWithBindings, bindings: [string, string, string, string, string, string, string, string]
): Promise<void> {
  if (!resolveRuntimeInstanceId() || bindings[1] !== resolveRuntimeInstanceId()) {
    throw new RlsMarketContextRequiredError("invalid_instance_id")
  }
  const builder = db.raw(REFUND_INGRESS_RECOVERY_SQL, bindings) as {
    toSQL?: () => { toNative: () => { sql: string } }
  } & PromiseLike<unknown>
  const allowedSql = typeof builder.toSQL === "function" ? builder.toSQL().toNative().sql : null
  const grant: SellerMarketLookupGrant = { remaining: 1, allowedSql, exception: "stripe_refund_recovery_insert" }
  try {
    await sellerMarketLookupStorage.run(grant, async () => { await builder })
  } finally {
    grant.remaining = 0
  }
}
