/**
 * Unit tests for MarketContextCache — Story 10-3, Task 5.1 (AC-5)
 *
 * Tests: loadFromDb, get hit, get miss, invalidation, TTL refresh.
 */

const mockRaw = jest.fn();
const mockResolve = jest.fn();
const mockInstallRlsPoolHook = jest.fn();

jest.mock("@medusajs/framework/utils", () => ({
  Modules: { API_KEY: "api_key" },
  ContainerRegistrationKeys: {
    PG_CONNECTION: "__pg_connection__",
    LOGGER: "logger",
  },
}));

const mockEmitAlert = jest.fn();
jest.mock("../../lib/alert-emit", () => ({
  emitStructuredAlert: (...args: unknown[]) => mockEmitAlert(...args),
}));

jest.mock("../../lib/rls-pool-hook", () => ({
  isRlsPoolHookInstalled: () => false,
  installRlsPoolHook: (...args: unknown[]) => mockInstallRlsPoolHook(...args),
  // Story 8.7 R-1: the cache reads through the named exception; the fake keeps
  // the contract (one raw read, rows returned).
  readSalesChannelMarketMapWithoutMarketContext: async (db: { raw: (sql: string) => Promise<{ rows: unknown[] }> }) =>
    (await db.raw("SELECT id, metadata->>'gp_market_id' AS market_id FROM sales_channel WHERE metadata->>'gp_market_id' IS NOT NULL")).rows,
}));

function createMockContainer() {
  const logger = { error: jest.fn() };
  const apiKey = { authenticate: jest.fn(async () => false) };

  mockResolve.mockImplementation((key: string) => {
    if (key === "__pg_connection__") return { raw: mockRaw };
    if (key === "logger") return logger;
    if (key === "api_key") return apiKey;
    return undefined;
  });
  return { resolve: mockResolve, logger } as any;
}

beforeEach(() => {
  jest.resetModules();
  mockRaw.mockReset();
  mockResolve.mockReset();
  mockInstallRlsPoolHook.mockReset();
  mockEmitAlert.mockReset();
});

describe("MarketContextCache", () => {
  it("loadFromDb populates map from sales_channel metadata", async () => {
    mockRaw.mockResolvedValue({
      rows: [
        { id: "sc_001", market_id: "bonbeauty" },
        { id: "sc_002", market_id: "bonevent" },
      ],
    });

    const { marketContextCache } = require("../../loaders/market-context-cache");

    await marketContextCache.init(createMockContainer());

    expect(mockRaw).toHaveBeenCalledTimes(1);
    expect(mockRaw).toHaveBeenCalledWith(
      expect.stringContaining("gp_market_id")
    );
    expect(marketContextCache.get("sc_001")).toBe("bonbeauty");
    expect(marketContextCache.get("sc_002")).toBe("bonevent");
    expect(marketContextCache.isLoaded()).toBe(true);

    marketContextCache.destroy();
  });

  it("get returns correct market_id for known SC (cache hit)", async () => {
    mockRaw.mockResolvedValue({
      rows: [{ id: "sc_abc", market_id: "bonbeauty" }],
    });

    const { marketContextCache } = require("../../loaders/market-context-cache");
    await marketContextCache.init(createMockContainer());

    expect(marketContextCache.get("sc_abc")).toBe("bonbeauty");

    marketContextCache.destroy();
  });

  it("get returns null for unknown SC (cache miss)", async () => {
    mockRaw.mockResolvedValue({
      rows: [{ id: "sc_abc", market_id: "bonbeauty" }],
    });

    const { marketContextCache } = require("../../loaders/market-context-cache");
    await marketContextCache.init(createMockContainer());

    expect(marketContextCache.get("sc_unknown")).toBeNull();

    marketContextCache.destroy();
  });

  it("invalidation clears cache and triggers reload", async () => {
    mockRaw
      .mockResolvedValueOnce({
        rows: [{ id: "sc_001", market_id: "bonbeauty" }],
      })
      .mockResolvedValueOnce({
        rows: [
          { id: "sc_001", market_id: "bonbeauty" },
          { id: "sc_002", market_id: "bonevent" },
        ],
      });

    const { marketContextCache } = require("../../loaders/market-context-cache");
    await marketContextCache.init(createMockContainer());

    expect(marketContextCache.get("sc_002")).toBeNull();

    marketContextCache.invalidate();

    // Flush the async reload triggered by invalidate()
    await new Promise((r) => setTimeout(r, 50));

    expect(mockRaw).toHaveBeenCalledTimes(2);
    expect(marketContextCache.get("sc_002")).toBe("bonevent");

    marketContextCache.destroy();
  });

  it("TTL triggers periodic reload", async () => {
    jest.useFakeTimers();

    mockRaw.mockResolvedValue({
      rows: [{ id: "sc_001", market_id: "bonbeauty" }],
    });

    const { marketContextCache } = require("../../loaders/market-context-cache");
    await marketContextCache.init(createMockContainer());

    expect(mockRaw).toHaveBeenCalledTimes(1);

    // Advance timer by TTL (60s) and flush async
    await jest.advanceTimersByTimeAsync(60_000);

    expect(mockRaw).toHaveBeenCalledTimes(2);

    marketContextCache.destroy();
    jest.useRealTimers();
  });

  it("retries startup load after initial failure", async () => {
    mockRaw
      .mockRejectedValueOnce(new Error("db unavailable"))
      .mockResolvedValueOnce({
        rows: [{ id: "sc_001", market_id: "bonbeauty" }],
      });

    const { marketContextCache } = require("../../loaders/market-context-cache");
    const container = createMockContainer();

    await expect(marketContextCache.ensureLoaded(container)).rejects.toThrow(
      "db unavailable"
    );
    await expect(marketContextCache.ensureLoaded(container)).resolves.toBeUndefined();

    expect(marketContextCache.get("sc_001")).toBe("bonbeauty");

    marketContextCache.destroy();
  });

  it("invalidate resets the refresh loop before reloading", async () => {
    jest.useFakeTimers();

    mockRaw.mockResolvedValue({
      rows: [{ id: "sc_001", market_id: "bonbeauty" }],
    });

    const { marketContextCache } = require("../../loaders/market-context-cache");
    await marketContextCache.init(createMockContainer());
    expect(mockRaw).toHaveBeenCalledTimes(1);

    marketContextCache.invalidate();
    await Promise.resolve();
    await Promise.resolve();

    expect(mockRaw).toHaveBeenCalledTimes(2);

    await jest.advanceTimersByTimeAsync(60_000);

    expect(mockRaw).toHaveBeenCalledTimes(3);

    marketContextCache.destroy();
    jest.useRealTimers();
  });

  it("startup loader primes cache and installs the RLS pool hook", async () => {
    mockRaw.mockResolvedValue({
      rows: [{ id: "sc_001", market_id: "bonbeauty" }],
    });

    const {
      default: marketContextCacheLoader,
      marketContextCache,
    } = require("../../loaders/market-context-cache");
    const container = createMockContainer();

    const originalArgv = process.argv;
    process.argv = [process.execPath, "/repo/node_modules/.bin/medusa", "start"];
    try {
      await marketContextCacheLoader({ container });
    } finally { process.argv = originalArgv; }

    expect(mockInstallRlsPoolHook).toHaveBeenCalledWith(
      { raw: mockRaw },
      container.logger
    );
    expect(marketContextCache.get("sc_001")).toBe("bonbeauty");

    marketContextCache.destroy();
  });
});

/**
 * v1.17.0 Story 2.8 (FR-1a, AD-52 pkt 7, ADR-251): jeden odczyt (KU-52.10),
 * limit wieku -> odmowa + alarm (KU-52.9), unieważnianie bez czyszczenia w miejscu.
 * Gdy ustawione GP_CACHE_FRESHNESS_PROBE_OUT, test zapisuje sondę dla członu
 * `market-context-cache-freshness` uprzęży AD-54.
 */
const probe: Record<string, unknown> = {};

function deferred<T>() {
  let resolve!: (v: T) => void;
  let reject!: (e: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

describe("Story 2.8 — MarketContextCache: jeden odczyt, limit wieku, unieważnianie", () => {
  afterAll(() => {
    const out = process.env.GP_CACHE_FRESHNESS_PROBE_OUT;
    if (out) {
      // eslint-disable-next-line @typescript-eslint/no-var-requires
      require("node:fs").writeFileSync(out, JSON.stringify(probe, null, 2) + "\n");
    }
  });

  it("AC-1/KU-52.10: K równoczesnych pierwszych żądań = 1 odczyt mapy (wspólna obietnica)", async () => {
    const gate = deferred<{ rows: unknown[] }>();
    mockRaw.mockReturnValue(gate.promise);
    const { marketContextCache } = require("../../loaders/market-context-cache");
    const container = createMockContainer();
    const K = 16;
    const all = Promise.all(
      Array.from({ length: K }, () => marketContextCache.ensureLoaded(container))
    );
    gate.resolve({ rows: [{ id: "sc_001", market_id: "bonbeauty" }] });
    await all;
    const reads = marketContextCache.stats().mapReads;
    probe.single_flight = { K, map_reads: reads, raw_calls: mockRaw.mock.calls.length };
    expect(reads).toBe(1);
    expect(mockRaw).toHaveBeenCalledTimes(1);
    expect(marketContextCache.get("sc_001")).toBe("bonbeauty");
    marketContextCache.destroy();
  });

  it("AC-1: podmiana atomowa — w trakcie przeładowania stara wersja nie jest czyszczona w miejscu", async () => {
    mockRaw.mockResolvedValueOnce({ rows: [{ id: "sc_001", market_id: "bonbeauty" }] });
    const { marketContextCache } = require("../../loaders/market-context-cache");
    const container = createMockContainer();
    await marketContextCache.ensureLoaded(container);
    const v1 = marketContextCache.stats().version;
    const gate = deferred<{ rows: unknown[] }>();
    mockRaw.mockReturnValueOnce(gate.promise);
    const refreshing = marketContextCache.refresh();
    // mid-flight: the old snapshot is intact (no clear())
    expect(marketContextCache.get("sc_001")).toBe("bonbeauty");
    gate.resolve({ rows: [{ id: "sc_001", market_id: "bonevent" }] });
    await refreshing;
    expect(marketContextCache.get("sc_001")).toBe("bonevent");
    expect(marketContextCache.stats().version).toBe(v1 + 1);
    probe.atomic_swap = { version_before: v1, version_after: v1 + 1 };
    marketContextCache.destroy();
  });

  it("brak parametru gp-ops = 2 × TTL; parametr ustawia maksymalny wiek", () => {
    const { resolveMaxAgeMs, TTL_MS, MAX_AGE_ENV } = require("../../loaders/market-context-cache");
    expect(resolveMaxAgeMs({})).toBe(2 * TTL_MS);
    expect(resolveMaxAgeMs({ [MAX_AGE_ENV]: "abc" })).toBe(2 * TTL_MS);
    expect(resolveMaxAgeMs({ [MAX_AGE_ENV]: "5000" })).toBe(5000);
  });

  it("AC-2: porażka odświeżenia emituje alarm (nie cichy catch)", async () => {
    mockRaw.mockResolvedValueOnce({ rows: [{ id: "sc_001", market_id: "bonbeauty" }] });
    const { marketContextCache, MARKET_CONTEXT_MAP_CODES } = require("../../loaders/market-context-cache");
    await marketContextCache.ensureLoaded(createMockContainer());
    mockRaw.mockRejectedValueOnce(new Error("db down"));
    await marketContextCache.refresh();
    expect(mockEmitAlert).toHaveBeenCalledWith(
      expect.objectContaining({ code: MARKET_CONTEXT_MAP_CODES.refreshFailed })
    );
    // still fresh -> still served
    expect(marketContextCache.get("sc_001")).toBe("bonbeauty");
    marketContextCache.destroy();
  });

  it("AC-2/KU-52.9: odświeżenie zawodzi dłużej niż maksymalny wiek -> odmowa z kodem + alarm, nie stara mapa", async () => {
    mockRaw.mockResolvedValueOnce({ rows: [{ id: "sc_001", market_id: "bonbeauty" }] });
    const lc = require("../../loaders/market-context-cache");
    const { marketContextCache, MarketContextMapStaleError, MARKET_CONTEXT_MAP_CODES } = lc;
    let t = 1_000_000;
    marketContextCache.now = () => t;
    marketContextCache.maxAgeMs = 120_000;
    const container = createMockContainer();
    await marketContextCache.ensureLoaded(container);
    mockRaw.mockRejectedValue(new Error("db down"));
    t += 120_001;
    await expect(marketContextCache.ensureLoaded(container)).rejects.toBeInstanceOf(
      MarketContextMapStaleError
    );
    const served = marketContextCache.get("sc_001");
    expect(served).toBeNull();
    const alarm = mockEmitAlert.mock.calls.map((c) => c[0]).find((a) => a.code === MARKET_CONTEXT_MAP_CODES.stale);
    expect(alarm).toBeDefined();
    probe.max_age = {
      max_age_ms: 120_000,
      age_ms: 120_001,
      refused_code: MARKET_CONTEXT_MAP_CODES.stale,
      alarm_code: alarm?.code ?? null,
      served_from_stale: served !== null,
    };
    marketContextCache.destroy();
  });

  it("AC-3: invalidate -> kolejne ensureLoaded czeka na nową mapę (nowa wersja)", async () => {
    mockRaw.mockResolvedValueOnce({ rows: [{ id: "sc_001", market_id: "bonbeauty" }] });
    const { marketContextCache } = require("../../loaders/market-context-cache");
    const container = createMockContainer();
    await marketContextCache.ensureLoaded(container);
    const before = marketContextCache.stats().version;
    mockRaw.mockResolvedValueOnce({ rows: [{ id: "sc_001", market_id: "bonevent" }] });
    marketContextCache.invalidate();
    await marketContextCache.ensureLoaded(container);
    const after = marketContextCache.stats().version;
    expect(after).toBe(before + 1);
    expect(marketContextCache.get("sc_001")).toBe("bonevent");
    probe.invalidate_local = { version_before: before, version_after: after, scope: "process" };
    marketContextCache.destroy();
  });

  it("AC-3 R-2/R-4: invalidate w trakcie odczytu (t0 start, t1 commit, t2 invalidate) -> ponowny odczyt, nowa mapa", async () => {
    const { marketContextCache } = require("../../loaders/market-context-cache");
    const container = createMockContainer();
    // t0: the read starts and sees the map BEFORE the channel change commits
    const firstRead = deferred<{ rows: unknown[] }>();
    mockRaw.mockReturnValueOnce(firstRead.promise);
    const t0 = marketContextCache.ensureLoaded(container);
    // t1: the channel change commits (the next read sees the new binding)
    mockRaw.mockResolvedValueOnce({ rows: [{ id: "sc_001", market_id: "bonevent" }] });
    // t2: invalidation arrives while the t0 read is still in flight
    marketContextCache.invalidate();
    const t2 = marketContextCache.ensureLoaded(container);
    firstRead.resolve({ rows: [{ id: "sc_001", market_id: "bonbeauty" }] });
    await t0;
    await t2;
    const s = marketContextCache.stats();
    probe.invalidate_during_flight = {
      map_reads: s.mapReads,
      served_after: marketContextCache.get("sc_001"),
      invalidated_after: s.invalidated,
    };
    expect(s.mapReads).toBe(2);
    expect(s.invalidated).toBe(false);
    expect(marketContextCache.get("sc_001")).toBe("bonevent");
    marketContextCache.destroy();
  });
});
