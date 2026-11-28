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

import { AsyncLocalStorage } from "node:async_hooks";

import { marketContextStorage } from "./market-context";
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
  logger?: HookLogger
): void {
  const client = pgConnection?.client;
  if (!client || installedClients.has(client)) {
    return;
  }

  installedClients.add(client);
  // v1.17.0 Story 4.1 (fix r2): sygnał INSTALACJI hooka związany z procesem
  // (pid) — uprząż smoke odróżnia go od znacznika wyjątku odczytu rynku
  // sprzedawcy i od znacznika starego procesu w tym samym logu.
  logger?.info?.(`${RLS_POOL_HOOK_INSTALLED_MARKER} pid=${process.pid}`);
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
      logger?.info?.("RLS pool hook named exception", {
        exception: grant.exception ?? SELLER_MARKET_LOOKUP_EXCEPTION,
      });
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
