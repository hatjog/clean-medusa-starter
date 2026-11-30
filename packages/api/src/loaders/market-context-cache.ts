import type { MedusaContainer } from "@medusajs/types";
import { ContainerRegistrationKeys, Modules } from "@medusajs/framework/utils";
import {
  installRlsPoolHook,
  isRlsPoolHookInstalled,
  readSalesChannelMarketMapWithoutMarketContext,
  type HookLogger,
} from "../lib/rls-pool-hook";
import { resolveProcessMode, assertHookInstallAllowed } from "../lib/boot/process-mode-table";
import { isCoreBootPhasesRegistered } from "../lib/boot/register-core-boot-phases";
import { emitStructuredAlert } from "../lib/alert-emit";
import { registerSecretApiKeyAuthenticationAdapter } from "../lib/secret-api-key-authentication";

export const TTL_MS = 60_000;

/**
 * v1.17.0 Story 2.8 (FR-1a, AD-52 pkt 7, ADR-251): maximum age of the map.
 * gp-ops parameter `GP_MARKET_CONTEXT_MAP_MAX_AGE_MS` (runtime env); missing or
 * invalid = 2 x TTL.
 */
export const MAX_AGE_ENV = "GP_MARKET_CONTEXT_MAP_MAX_AGE_MS";

export function resolveMaxAgeMs(
  env: Record<string, string | undefined> = process.env
): number {
  const raw = env[MAX_AGE_ENV];
  const parsed = raw === undefined || raw === "" ? NaN : Number(raw);
  return Number.isInteger(parsed) && parsed > 0 ? parsed : 2 * TTL_MS;
}

/** Refusal / alarm codes of the map (AD-72: the alarm is a structured alert). */
export const MARKET_CONTEXT_MAP_CODES = {
  stale: "GP_MARKET_CONTEXT_MAP_STALE",
  refreshFailed: "GP_MARKET_CONTEXT_MAP_REFRESH_FAILED",
} as const;

/** Thrown instead of serving from a map older than the maximum age (KU-52.9). */
export class MarketContextMapStaleError extends Error {
  readonly gpCode = MARKET_CONTEXT_MAP_CODES.stale;
  readonly ageMs: number | null;
  readonly maxAgeMs: number;

  constructor(ageMs: number | null, maxAgeMs: number) {
    super(
      `${MARKET_CONTEXT_MAP_CODES.stale}: market context map age ${
        ageMs ?? "unloaded"
      } ms exceeds max ${maxAgeMs} ms`
    );
    this.name = "MarketContextMapStaleError";
    this.ageMs = ageMs;
    this.maxAgeMs = maxAgeMs;
  }
}

function resolveLogger(container: MedusaContainer | null) {
  if (!container) {
    return undefined;
  }

  try {
    return container.resolve(ContainerRegistrationKeys.LOGGER) as
      | HookLogger
      | undefined;
  } catch {
    return undefined;
  }
}

type MapSnapshot = {
  readonly scToMarket: ReadonlyMap<string, string>;
  readonly version: number;
  readonly loadedAt: number;
};

class MarketContextCache {
  // One immutable snapshot, replaced by a single assignment (atomic swap, AC-1).
  private snapshot: MapSnapshot | null = null;
  private invalidated = false;
  private refreshTimer: ReturnType<typeof setInterval> | null = null;
  private container: MedusaContainer | null = null;
  // Single-flight: every concurrent caller awaits the SAME read (AC-1, KU-52.10).
  private inflight: Promise<void> | null = null;
  // Invalidation generation (fix R-2/R-4): a load serves the generation it was
  // started for; an invalidate() during a flight bumps the generation, so the
  // running read cannot clear the flag and a follow-up read is chained after it.
  private generation = 0;
  private inflightGeneration = -1;
  private mapReads = 0;
  private versionSeq = 0;
  private lastRefreshError: unknown = null;
  now: () => number = () => Date.now();
  maxAgeMs: number = resolveMaxAgeMs();

  /**
   * Called from the `/store/*` hook with req.scope as container. Serves the
   * current snapshot while it is fresh and not invalidated; otherwise awaits the
   * shared load. A map older than `maxAgeMs` is NEVER served (AC-2).
   */
  async ensureLoaded(container: MedusaContainer): Promise<void> {
    this.container = container;
    if (this.snapshot && !this.invalidated && !this.isStale()) return;
    try {
      await this.load();
    } catch (error) {
      if (this.snapshot && !this.isStale() && !this.invalidated) return;
      if (this.snapshot) {
        // Map exists but is too old (or invalidated and the reload failed):
        // refuse with a code, never serve from it.
        throw this.staleError();
      }
      throw error;
    }
    if (!this.refreshTimer) this.startRefreshLoop();
    if (this.isStale()) throw this.staleError();
  }

  async init(container: MedusaContainer): Promise<void> {
    this.container = container;
    await this.load();
    this.startRefreshLoop();
  }

  /** Shared load: one read per flight, the snapshot swapped in one assignment. */
  load(): Promise<void> {
    const generation = this.generation;
    if (this.inflight && this.inflightGeneration === generation) {
      return this.inflight;
    }
    // A flight started before the latest invalidate() may have read the map
    // before the channel change committed: chain a fresh read after it.
    const previous = this.inflight;
    const run = (previous ? previous.catch(() => undefined) : Promise.resolve()).then(
      () => this.loadFromDb(generation)
    );
    const flight: Promise<void> = run.finally(() => {
      if (this.inflight === flight) this.inflight = null;
    });
    this.inflight = flight;
    this.inflightGeneration = generation;
    return flight;
  }

  async loadFromDb(generation: number = this.generation): Promise<void> {
    if (!this.container) return;

    const pgConnection = this.container.resolve(
      ContainerRegistrationKeys.PG_CONNECTION
    );

    this.mapReads += 1;
    // Story 8.7 fix round 2 (R-1): this read PRODUCES the market context of
    // `/store/*`, so it cannot run inside one. It goes through the named
    // one-shot exception `SALES_CHANNEL_MARKET_MAP_EXCEPTION` of the RLS pool
    // hook (one fixed query), not around the hook.
    const rows = await readSalesChannelMarketMapWithoutMarketContext(pgConnection);

    const newMap = new Map<string, string>();
    for (const row of rows) {
      if (row.market_id) {
        newMap.set(row.id, row.market_id);
      }
    }

    this.versionSeq += 1;
    this.snapshot = {
      scToMarket: newMap,
      version: this.versionSeq,
      loadedAt: this.now(),
    };
    // Only a read started at the current generation clears the invalidation;
    // an older read keeps the snapshot flagged (it may predate the change).
    if (generation === this.generation) this.invalidated = false;
    this.lastRefreshError = null;
  }

  /** Periodic refresh — a failure raises an alarm (AD-72), never a silent catch. */
  async refresh(): Promise<void> {
    try {
      await this.load();
    } catch (err) {
      this.lastRefreshError = err;
      this.raiseRefreshAlarm(err);
    }
  }

  get(scId: string): string | null {
    if (!this.snapshot || this.isStale()) return null;
    return this.snapshot.scToMarket.get(scId) ?? null;
  }

  /**
   * Bus-driven invalidation (AC-3): the current snapshot is no longer served;
   * the next request awaits the shared reload. The map is not cleared in place —
   * the new snapshot replaces it in one assignment.
   */
  invalidate(): void {
    this.generation += 1;
    this.invalidated = true;
    if (this.container) {
      this.load()
        .then(() => this.startRefreshLoop())
        .catch((err) => {
          this.lastRefreshError = err;
          this.raiseRefreshAlarm(err);
        });
    }
  }

  isLoaded(): boolean {
    return this.snapshot !== null;
  }

  isStale(): boolean {
    if (!this.snapshot) return true;
    return this.now() - this.snapshot.loadedAt > this.maxAgeMs;
  }

  /** Evidence counters (AC-1/AC-3): number of map reads and the map version. */
  stats(): {
    mapReads: number;
    version: number | null;
    loadedAt: number | null;
    invalidated: boolean;
    maxAgeMs: number;
  } {
    return {
      mapReads: this.mapReads,
      version: this.snapshot?.version ?? null,
      loadedAt: this.snapshot?.loadedAt ?? null,
      invalidated: this.invalidated,
      maxAgeMs: this.maxAgeMs,
    };
  }

  private staleError(): MarketContextMapStaleError {
    const age = this.snapshot ? this.now() - this.snapshot.loadedAt : null;
    const error = new MarketContextMapStaleError(age, this.maxAgeMs);
    emitStructuredAlert({
      severity: "CRITICAL",
      code: MARKET_CONTEXT_MAP_CODES.stale,
      message: "market context map exceeded max age; /store/* refused",
      context: {
        age_ms: age,
        max_age_ms: this.maxAgeMs,
        map_version: this.snapshot?.version ?? null,
        last_refresh_error:
          this.lastRefreshError instanceof Error
            ? this.lastRefreshError.message
            : this.lastRefreshError === null
              ? null
              : String(this.lastRefreshError),
      },
    });
    return error;
  }

  private raiseRefreshAlarm(err: unknown): void {
    const message = err instanceof Error ? err.message : String(err);
    emitStructuredAlert({
      severity: "ERROR",
      code: MARKET_CONTEXT_MAP_CODES.refreshFailed,
      message: "MarketContextCache refresh failed",
      context: {
        error: message,
        map_version: this.snapshot?.version ?? null,
        max_age_ms: this.maxAgeMs,
      },
    });
    resolveLogger(this.container)?.error?.("MarketContextCache refresh failed", err);
  }

  private startRefreshLoop(): void {
    this.stopRefreshLoop();
    this.refreshTimer = setInterval(() => {
      void this.refresh();
    }, TTL_MS);
    this.refreshTimer.unref?.();
  }

  private stopRefreshLoop(): void {
    if (this.refreshTimer) {
      clearInterval(this.refreshTimer);
      this.refreshTimer = null;
    }
  }

  destroy(): void {
    this.stopRefreshLoop();
    this.snapshot = null;
    this.invalidated = false;
    this.inflight = null;
    this.inflightGeneration = -1;
    this.generation = 0;
    this.mapReads = 0;
    this.lastRefreshError = null;
    this.maxAgeMs = resolveMaxAgeMs();
    this.now = () => Date.now();
  }
}

export type { MarketContextCache };
export const marketContextCache = new MarketContextCache();

export default async function marketContextCacheLoader({
  container,
}: {
  container: MedusaContainer;
}): Promise<void> {
  const pgConnection = container.resolve(ContainerRegistrationKeys.PG_CONNECTION);
  const decision = resolveProcessMode(process.argv, {
    env: process.env,
    // Explicit entry declarations of this workspace's Medusa test runner scripts.
    integrationTestRunner: ["integration:http", "integration:modules"].includes(process.env.TEST_TYPE ?? ""),
  });
  assertHookInstallAllowed(decision.mode, isRlsPoolHookInstalled(pgConnection));
  if (!decision.installsHook) return;
  // ADR-276: na rzeczywistym boocie S-1 rejestruje F4; loader cache nie uzbraja przed createDefaults/F3.
  if (isCoreBootPhasesRegistered()) return;
  // Before the core router authenticates any /admin request. No request-wide grant.
  registerSecretApiKeyAuthenticationAdapter(container.resolve(Modules.API_KEY), pgConnection);
  installRlsPoolHook(pgConnection, resolveLogger(container));
  await marketContextCache.ensureLoaded(container);
}
