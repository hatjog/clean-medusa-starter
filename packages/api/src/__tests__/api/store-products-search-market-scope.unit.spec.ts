/**
 * v1.17.0 Story 2.6 (AC2 DW-15-097, AC4 ADR-262, KU-57.2) —
 * `POST /store/products/search`: rynek wyłącznie z `marketContextStorage`,
 * warstwa `gp.market_id` w zapytaniu, brak kontekstu = odmowa z kodem.
 */
const mockSearch = jest.fn();
const mockGraph = jest.fn();
const mockAugment = jest.fn();

jest.mock("@medusajs/framework/utils", () => ({
  ContainerRegistrationKeys: {
    PG_CONNECTION: "__pg_connection__",
    QUERY: "__query__",
    LOGGER: "logger",
  },
  QueryContext: (value: unknown) => value,
}));

jest.mock("../../lib/multi-vendor-resolver", () => ({
  augmentProductsWithVendorMeta: (...args: unknown[]) => mockAugment(...args),
}));

jest.mock("../../lib/product-market-scope", () => {
  const actual = jest.requireActual("../../lib/product-market-scope");
  return {
    ...actual,
    searchProductIdsForSalesChannel: (...args: unknown[]) => mockSearch(...args),
  };
});

jest.mock("@medusajs/framework/http", () => ({
  defineMiddlewares: (config: unknown) => config,
  authenticate: () => jest.fn(),
}));
jest.mock("../../lib/rls-pool-hook", () => ({ installRlsPoolHook: jest.fn() }));
jest.mock("../../loaders/market-context-cache", () => ({
  marketContextCache: { ensureLoaded: jest.fn(), get: jest.fn() },
}));

import knexFactory from "knex";

import { POST, SEARCH_MARKET_SCOPE_UNRESOLVABLE_MESSAGE } from "../../api/store/products/search/route";
import { MARKET_SCOPE_UNRESOLVABLE_MESSAGE } from "../../api/middlewares";
import { marketContextStorage } from "../../lib/market-context";
import {
  applyProductMarketLayer,
  SearchMarketScopeMissingError,
} from "../../lib/product-market-scope";
import {
  _resetForTest,
  computeRangeStats,
  MARKET_SCOPE_DENIED_COHORT,
} from "../../lib/request-log-aggregator";

const actualScope = jest.requireActual("../../lib/product-market-scope");

function makeRes() {
  return {
    statusCode: 200,
    body: null as unknown,
    status(code: number) {
      this.statusCode = code;
      return this;
    },
    json(data: unknown) {
      this.body = data;
      return data;
    },
  };
}

function makeReq(logger: { warn: jest.Mock }, body: Record<string, unknown> = { query: "masaz" }) {
  // Kształt realnego wejścia: trasa plikowa Medusy, pełna ścieżka w originalUrl.
  return {
    path: "/",
    originalUrl: "/store/products/search",
    method: "POST",
    body,
    scope: {
      resolve: jest.fn((key: string) => {
        if (key === "__pg_connection__") return "db";
        if (key === "__query__") return { graph: mockGraph };
        if (key === "logger") return logger;
        return undefined;
      }),
    },
  } as any;
}

describe("Story 2.6 — POST /store/products/search: izolacja rynku", () => {
  let logger: { warn: jest.Mock };

  beforeEach(() => {
    mockSearch.mockReset();
    mockGraph.mockReset();
    mockAugment.mockReset();
    logger = { warn: jest.fn() };
    _resetForTest();
  });

  it("AC2: zapytanie dostaje rynek i kanał wprost z marketContextStorage", async () => {
    mockSearch.mockResolvedValue({ productIds: ["prod_bb"], count: 1 });
    mockGraph.mockResolvedValue({ data: [{ id: "prod_bb" }] });
    const res = makeRes();

    await marketContextStorage.run({ market_id: "bonbeauty", sales_channel_id: "sc_bb" }, async () => {
      await POST(makeReq(logger), res as any);
    });

    expect(res.statusCode).toBe(200);
    expect(mockSearch).toHaveBeenCalledTimes(1);
    expect(mockSearch.mock.calls[0][1]).toEqual({ salesChannelId: "sc_bb", marketId: "bonbeauty" });
    expect((res.body as { products: Array<{ id: string }> }).products.map((p) => p.id)).toEqual(["prod_bb"]);
  });

  it("AC2: rynek NIE jest wyliczany z ciała ani nagłówka żądania", async () => {
    mockSearch.mockResolvedValue({ productIds: [], count: 0 });
    const req = makeReq(logger, { query: "x", market_id: "testmarketb" });
    req.headers = { "x-gp-market-id": "testmarketb" };
    const res = makeRes();

    await marketContextStorage.run({ market_id: "bonbeauty", sales_channel_id: "sc_bb" }, async () => {
      await POST(req, res as any);
    });

    expect(mockSearch.mock.calls[0][1].marketId).toBe("bonbeauty");
  });

  it.each([
    ["context_missing", undefined],
    ["sales_channel_id_missing", { market_id: "bonbeauty" }],
    ["market_id_missing", { sales_channel_id: "sc_bb" }],
  ])("AC2/AC1: %s ⇒ 403 z kodem, nigdy pusta 200 i nigdy zapytanie", async (reason, context) => {
    const res = makeRes();
    const run = () => POST(makeReq(logger), res as any);
    if (context) {
      await marketContextStorage.run(context as any, run);
    } else {
      await run();
    }

    expect(res.statusCode).toBe(403);
    expect(res.body).toEqual({ message: SEARCH_MARKET_SCOPE_UNRESOLVABLE_MESSAGE, reason });
    expect(mockSearch).not.toHaveBeenCalled();
    const [, payload] = logger.warn.mock.calls[0];
    expect(payload.path).toBe("/store/products/search");
    expect(computeRangeStats(0, Date.now() + 1, MARKET_SCOPE_DENIED_COHORT).sample_size).toBe(1);
  });

  it("odmowa search ma ten sam komunikat co odmowa listingu (jeden kontrakt)", () => {
    expect(SEARCH_MARKET_SCOPE_UNRESOLVABLE_MESSAGE).toBe(MARKET_SCOPE_UNRESOLVABLE_MESSAGE);
  });
});

describe("Story 2.6 — warstwa gp.market_id w zapytaniu search (KU-57.2)", () => {
  const db = knexFactory({ client: "pg" });

  afterAll(async () => {
    await db.destroy();
  });

  it("KU-57.2: warstwa rynku jest w SQL i wiąże rynek żądania", () => {
    const sql = applyProductMarketLayer(db("product as product").select("product.id"), "bonbeauty").toSQL();
    expect(sql.sql).toContain("product.metadata->'gp'->>'market_id'");
    expect(sql.bindings).toContain("bonbeauty");
  });

  it("AC4: searchProductIdsForSalesChannel nakłada warstwę rynku na zapytanie (produkt testmarketb w kanale bonbeauty odpada)", async () => {
    const seen: string[] = [];
    const spyDb: any = (table: string) => {
      const qb = db(table);
      const origClone = qb.clone.bind(qb);
      qb.clone = () => {
        seen.push(qb.toSQL().sql);
        return origClone();
      };
      return qb;
    };
    spyDb.from = () => ({ count: () => ({ first: async () => ({ count: "0" }) }) });
    try {
      await actualScope.searchProductIdsForSalesChannel(
        spyDb,
        { salesChannelId: "sc_bb", marketId: "bonbeauty" },
        { query: "", offset: 0, limit: 10 }
      );
    } catch {
      // brak połączenia z bazą przy stronicowaniu — interesuje nas zbudowane SQL
    }
    expect(seen.length).toBeGreaterThan(0);
    expect(seen[0]).toContain("'market_id'");
    expect(seen[0]).toContain("\"psc\".\"sales_channel_id\"");
  });

  it.each([
    ["sales_channel_id", { salesChannelId: "", marketId: "bonbeauty" }],
    ["market_id", { salesChannelId: "sc_bb", marketId: "" }],
  ])("fail-closed: brak %s w zakresie ⇒ błąd, nie zapytanie bez warstwy", async (missing, scope) => {
    await expect(
      actualScope.searchProductIdsForSalesChannel("db" as any, scope, { query: "", offset: 0, limit: 1 })
    ).rejects.toThrow(SearchMarketScopeMissingError);
    await expect(
      actualScope.searchProductIdsForSalesChannel("db" as any, scope, { query: "", offset: 0, limit: 1 })
    ).rejects.toMatchObject({ missing });
  });
});
