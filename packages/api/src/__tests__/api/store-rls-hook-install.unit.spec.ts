/**
 * v1.17.0 Story 2.2 — fix R-1 i R-6 (checkpoint PO).
 *
 * R-1: pod łatką frameworka hak klucza /store uruchamia rdzeń i `next()` WEWNĄTRZ
 * `marketContextStorage`, więc `resolveRequestMarketContext` wraca gałęzią
 * istniejącego kontekstu. Hook RLS puli MUSI zainstalować się także tam.
 * Test używa PRAWDZIWEGO `installRlsPoolHook` / `isRlsPoolHookInstalled`
 * (bez mocka `rls-pool-hook`).
 *
 * R-6: test konsumenta pozostałego wyjątku w `ensurePublishableKeyContext`:
 * gałąź `query.graph` (hook niezainstalowany) i gałąź nazwanego wyjątku
 * `readPublishableKeySalesChannelsWithoutMarketContext` (hook zainstalowany).
 */

const mockEnsureLoaded = jest.fn();
const mockGet = jest.fn();

jest.mock("@medusajs/framework/http", () => ({
  defineMiddlewares: (config: unknown) => config,
  authenticate: () => jest.fn(),
}));

jest.mock("@medusajs/framework/utils", () => ({
  ContainerRegistrationKeys: {
    PG_CONNECTION: "__pg_connection__",
    QUERY: "__query__",
    LOGGER: "logger",
  },
}));

jest.mock("../../loaders/market-context-cache", () => ({
  marketContextCache: {
    ensureLoaded: (...args: unknown[]) => mockEnsureLoaded(...args),
    get: (...args: unknown[]) => mockGet(...args),
  },
}));

jest.mock("../../lib/product-market-scope", () => ({
  filterProductIdsByFilters: jest.fn(),
  listProductIdsForSalesChannel: jest.fn(),
}));

import { marketContextMiddleware } from "../../api/middlewares";
import { marketContextStorage } from "../../lib/market-context";
import {
  _resetRlsPoolHook,
  installRlsPoolHook,
  isRlsPoolHookInstalled,
  PUBLISHABLE_KEY_SALES_CHANNELS_SQL,
} from "../../lib/rls-pool-hook";

function pgConnection() {
  const rawCalls: Array<{ sql: string; bindings?: unknown[] }> = [];
  const conn = {
    client: {
      acquireConnection: jest.fn(async () => ({ query: jest.fn(async () => ({ rows: [] })) })),
      releaseConnection: jest.fn(async () => undefined),
    },
    raw: (sql: string, bindings?: unknown[]) => {
      rawCalls.push({ sql, bindings });
      const result = { rows: [{ id: "apk_1", revoked_at: null, sales_channel_id: "sc_bb" }] };
      return {
        toSQL: () => ({ toNative: () => ({ sql }) }),
        then: (resolve: (v: unknown) => unknown, reject?: (e: unknown) => unknown) =>
          Promise.resolve(result).then(resolve, reject),
      };
    },
  };
  return { conn, rawCalls };
}

function storeRequest(pg: unknown, graph = jest.fn()) {
  return {
    path: "/store/products",
    get: (name: string) => (name === "x-publishable-api-key" ? "pk_bb" : undefined),
    headers: {},
    scope: {
      resolve: jest.fn((key: string) => {
        if (key === "__pg_connection__") return pg;
        if (key === "__query__") return { graph };
        if (key === "logger") return { info: jest.fn(), error: jest.fn(), warn: jest.fn() };
        return undefined;
      }),
    },
  } as any;
}

const PREVIOUS_GP_INSTANCE_ID = process.env.GP_INSTANCE_ID;
beforeEach(() => {
  process.env.GP_INSTANCE_ID = "gp-test-instance";
  _resetRlsPoolHook();
  mockEnsureLoaded.mockReset();
  mockEnsureLoaded.mockResolvedValue(undefined);
  mockGet.mockReset();
  mockGet.mockReturnValue("bonbeauty");
});
afterAll(() => {
  if (PREVIOUS_GP_INSTANCE_ID === undefined) delete process.env.GP_INSTANCE_ID;
  else process.env.GP_INSTANCE_ID = PREVIOUS_GP_INSTANCE_ID;
  _resetRlsPoolHook();
});

describe("Story 2.2 fix R-1 — hook RLS instaluje się przy ruchu /store pod łatką", () => {
  it("żądanie /store z kluczem w kontekście ustawionym przez hak klucza ⇒ isRlsPoolHookInstalled(pg) === true", async () => {
    const { conn } = pgConnection();
    const req = storeRequest(conn);
    expect(isRlsPoolHookInstalled(conn as any)).toBe(false);
    const next = jest.fn();

    // tak wywołuje łańcuch po łatce: hak klucza uruchamia rdzeń i next() w kontekście
    await marketContextStorage.run(
      { market_id: "bonbeauty", instance_id: "gp-test-instance", sales_channel_id: "sc_bb" },
      () => marketContextMiddleware(req, {} as any, next)
    );

    expect(next).toHaveBeenCalledTimes(1);
    expect(isRlsPoolHookInstalled(conn as any)).toBe(true);
  });

  it("drugie żądanie nie instaluje ponownie (idempotencja) i dalej przechodzi", async () => {
    const { conn } = pgConnection();
    const ctx = { market_id: "bonbeauty", instance_id: "gp-test-instance", sales_channel_id: "sc_bb" };
    await marketContextStorage.run(ctx, () => marketContextMiddleware(storeRequest(conn), {} as any, jest.fn()));
    const patchedAcquire = conn.client.acquireConnection;
    const next = jest.fn();
    await marketContextStorage.run(ctx, () => marketContextMiddleware(storeRequest(conn), {} as any, next));
    expect(conn.client.acquireConnection).toBe(patchedAcquire);
    expect(next).toHaveBeenCalledTimes(1);
  });
});

describe("Story 2.2 fix R-6 — konsument wyjątku w ensurePublishableKeyContext", () => {
  it("gałąź graph: hook niezainstalowany ⇒ query.graph, bez odczytu przez wyjątek", async () => {
    const { conn, rawCalls } = pgConnection();
    const graph = jest.fn(async () => ({
      data: [{ id: "apk_1", token: "pk_bb", revoked_at: null, sales_channels_link: [{ sales_channel_id: "sc_bb" }] }],
    }));
    const req = storeRequest(conn, graph);
    await marketContextMiddleware(req, {} as any, jest.fn());
    expect(graph).toHaveBeenCalledTimes(1);
    expect(rawCalls).toHaveLength(0);
    expect(req.publishable_key_context?.sales_channel_ids).toEqual(["sc_bb"]);
  });

  it("gałąź wyjątku: hook zainstalowany ⇒ jedno zapytanie PUBLISHABLE_KEY_SALES_CHANNELS_SQL, graph niewołany", async () => {
    const { conn, rawCalls } = pgConnection();
    installRlsPoolHook(conn as any);
    const graph = jest.fn(async () => {
      throw new Error("graph must not run under the installed hook");
    });
    const req = storeRequest(conn, graph);
    const next = jest.fn();
    await marketContextMiddleware(req, {} as any, next);
    expect(graph).not.toHaveBeenCalled();
    expect(rawCalls).toEqual([{ sql: PUBLISHABLE_KEY_SALES_CHANNELS_SQL, bindings: ["pk_bb"] }]);
    expect(req.publishable_key_context?.sales_channel_ids).toEqual(["sc_bb"]);
    expect(next).toHaveBeenCalledTimes(1);
  });
});
