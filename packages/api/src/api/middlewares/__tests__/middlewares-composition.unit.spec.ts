/**
 * v1.17.0 Story 3.1 (AC4, AD-53): middleware registration per surface class.
 * `api/middlewares.ts` glues `CLASS_ROUTE_MODULES` (one `api/middlewares/<klasa>.ts`
 * per class) BEFORE its legacy inline routes (fix round 2; migration: DW-15-475).
 */
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

jest.mock("@medusajs/framework/http", () => ({
  defineMiddlewares: (config: unknown) => config,
  authenticate: () => jest.fn(),
}));
jest.mock("@medusajs/framework/utils", () => ({
  ContainerRegistrationKeys: { PG_CONNECTION: "__pg_connection__", QUERY: "__query__", LOGGER: "logger" },
  Modules: {},
}));
jest.mock("../../../loaders/market-context-cache", () => ({
  marketContextCache: { ensureLoaded: jest.fn(), get: jest.fn() },
}));
jest.mock("../../../lib/product-market-scope", () => ({
  filterProductIdsByFilters: jest.fn(),
  listProductIdsForSalesChannel: jest.fn(),
}));

import middlewaresConfig from "../../middlewares";
import { CLASS_ROUTE_MODULES } from "../classes";
import { OPERATOR_ENTRY_MATCHERS } from "../operator";
import { ClassRouteCompositionError, composeClassRoutes } from "../compose-class-routes";
import { OBSERVED_SURFACE_PREFIXES, observedSurfaceMiddleware, observedSurfaceName } from "../observation";
import { RLS_RUNTIME_REGISTRY_OUT_ENV, _resetObservationStarts } from "../../../lib/rls-observation-mode";
import {
  RuntimeRegistryProducerError,
  collectRuntimeSurfaceRegistry,
  filePatternFilter,
  routeTemplateFor,
  routesFromRouter,
  setRouteTemplates,
} from "../../../lib/runtime-surface-registry";
import {
  RLS_OBSERVATION_MODE_ENV,
  RLS_OBSERVATION_OUT_ENV,
  RlsMarketContextRequiredError,
  RlsObservationModeRefusedError,
  _resetRlsPoolHook,
} from "../../../lib/rls-pool-hook";

/** Frozen at Story 3.1 (32 inline matchers); migration to class modules: DW-15-475. */
const LEGACY_INLINE_MATCHERS: readonly string[] = [
  "/webhooks/stripe",
  "/webhooks/stripe/payment-intent",
  "/store/carts/:id/complete",
  "/store/payment-collections/:id/payment-sessions",
  "/store/carts/:id/line-items",
  "/store/carts/:id/line-items/:line_id",
  "BREVO_PROVIDER_ROUTE_MATCHER",
  "/store/orders/:id/payment-status",
  "/store/entitlements",
  "/store/payment-collections/:id/payment-sessions/stripe/refresh",
  "/store/account/magic-links/revoke-all",
  "VENDOR_HMAC_MATCHER",
  "/vendor/auth/sessions",
  "/vendor/magic-links/:jti/revoke",
  "/auth/user/emailpass",
  "/admin/operator/*",
  "/v1/admin/*",
  "/admin/vendors/*",
  "/admin/entitlements/*",
  "/admin/magic-links/*",
  "/admin/recovery",
  "/auth/customer/emailpass/register",
  "/auth/customer/emailpass",
  "/auth/customer/emailpass/reset-password",
  "/store/*",
  "/store/customers",
  "/store/customers/me*",
  "/store/orders/:id",
  "/store/orders*",
  "/store/carts*",
  "/store/products",
  "/store/products/:id",
];
const MIDDLEWARES_DIR = join(__dirname, "..");
type Cfg = { routes: Array<{ matcher: unknown; middlewares?: unknown[] }> };

describe("middleware class composition (AC4)", () => {
  it("api/middlewares.ts STARTS with exactly the sum of the class modules, in list order (fix round 2)", () => {
    const routes = (middlewaresConfig as unknown as Cfg).routes;
    const classRoutes = CLASS_ROUTE_MODULES.flatMap((m) => m.routes);
    expect(classRoutes.length).toBeGreaterThan(0);
    const head = routes.slice(0, classRoutes.length);
    head.forEach((r, i) => expect(r).toBe(classRoutes[i]));
    expect(CLASS_ROUTE_MODULES[0].className).toBe("observation");
  });

  it("framework RoutesSorter keeps the observation carrier ahead of the GP inline /store/* middlewares (LOW, fix round 2)", () => {
    const httpDir = dirname(require.resolve("@medusajs/framework/http"));
    const { RoutesSorter } = jest.requireActual(join(httpDir, "routes-sorter.js")) as {
      RoutesSorter: new (r: unknown[]) => { sort(): Array<{ matcher: string; handler: unknown }> };
    };
    const routes = (middlewaresConfig as unknown as Cfg).routes;
    const flat = routes.flatMap((r) =>
      (r.middlewares ?? []).map((handler) => ({ matcher: r.matcher, handler, methods: undefined }))
    );
    const sorted = new RoutesSorter(flat).sort().filter((r) => r.matcher === "/store/*");
    expect(sorted.length).toBeGreaterThan(1);
    expect(sorted[0].handler).toBe(observedSurfaceMiddleware);
  });

  it("every class module lives in api/middlewares/<className>.ts", () => {
    for (const m of CLASS_ROUTE_MODULES) {
      expect(existsSync(join(MIDDLEWARES_DIR, `${m.className}.ts`))).toBe(true);
    }
  });

  // AC4 is PARTIAL (DW-15-475): legacy inline routes stay in api/middlewares.ts.
  // This test does NOT claim the split is done — it is a ratchet: the inline
  // matcher set may only shrink, never grow, and no class matcher is inlined.
  it("AC4 partial — inline route ratchet (DW-15-475): no NEW inline route, class routes only via modules", () => {
    const src = readFileSync(join(MIDDLEWARES_DIR, "..", "middlewares.ts"), "utf8");
    expect(src).toContain('import { CLASS_ROUTE_MODULES } from "./middlewares/classes"');
    expect(src).toContain("...composeClassRoutes(CLASS_ROUTE_MODULES)");
    const inline = [...src.matchAll(/^\s+matcher:\s*([^,\n]+),/gm)].map((m) => m[1].trim().replace(/^"|"$/g, ""));
    for (const m of inline) expect(LEGACY_INLINE_MATCHERS).toContain(m);
    expect(src).not.toContain("observedSurfaceMiddleware");
    const routes = (middlewaresConfig as unknown as Cfg).routes;
    const classCount = CLASS_ROUTE_MODULES.flatMap((m) => m.routes).length;
    // Integracja 3.1 ⊕ 3.2 (sesja główna 2026-11-28): klasa `operator` (Story 3.2, ADR-268) jest
    // modułem klasy wklejanym własnym builderem `...buildOperatorRouteMiddlewares(...)` (zależność
    // `requestLogMetricsMiddleware` z middlewares.ts) — jej trasy nie są inline i nie należą do zapadki.
    expect(src).toContain("...buildOperatorRouteMiddlewares(");
    const operatorCount = OPERATOR_ENTRY_MATCHERS.length;
    expect(routes.length - classCount - operatorCount).toBe(inline.length);
  });

  it.each([
    ["duplicate class", [{ className: "a", routes: [{ matcher: "/x" }] }, { className: "a", routes: [{ matcher: "/y" }] }], "duplicate class"],
    ["invalid class name", [{ className: "Bad_Name", routes: [{ matcher: "/x" }] }], "invalid class name"],
    ["class without routes", [{ className: "a", routes: [] }], "registers no routes"],
    ["route without matcher", [{ className: "a", routes: [{ matcher: "" }] }], "without matcher"],
  ])("composition refuses %s", (_n, mods, msg) => {
    expect(() => composeClassRoutes(mods as never)).toThrow(ClassRouteCompositionError);
    expect(() => composeClassRoutes(mods as never)).toThrow(msg);
  });
});

describe("observation surface carrier (AC1 — trasa w zapisie, realny punkt wejścia)", () => {
  const OUT = join(mkdtempSync(join(tmpdir(), "gp-obs-")), "observation.json");
  const REG = join(dirname(OUT), "registry.json");
  const savedEnv = { ...process.env };

  function pool(db: string, role: string | null) {
    const connection = { query: jest.fn(), end: jest.fn() };
    const client = {
      acquireConnection: jest.fn().mockResolvedValue(connection),
      releaseConnection: jest.fn(),
      destroyRawConnection: jest.fn(),
    };
    const raw = jest.fn(async (sql: string) => {
      if (sql.includes("current_database")) return { rows: [{ name: db }] };
      return { rows: role === null ? [] : [{ stack_role: role }] };
    });
    return { client, raw };
  }
  function req(pg: unknown, method: string, originalUrl: string) {
    return {
      method,
      originalUrl,
      path: "/", // Express strips the mount path under app.use("/store/*") — R-2
      scope: { resolve: (k: string) => (k === "__pg_connection__" ? pg : undefined) },
    } as never;
  }

  beforeEach(() => {
    _resetRlsPoolHook();
    _resetObservationStarts();
    setRouteTemplates(["/store/vouchers/:code", "/hooks/notifications/brevo/:token", "/webhooks/stripe", "/admin/stores"]);
  });
  afterEach(() => {
    process.env = { ...savedEnv };
    setRouteTemplates(null);
  });

  it("observation mode not requested: pass-through, no hook install", () => {
    delete process.env[RLS_OBSERVATION_MODE_ENV];
    const next = jest.fn();
    observedSurfaceMiddleware({ method: "GET", originalUrl: "/admin/stores" } as never, {} as never, next);
    expect(next).toHaveBeenCalledWith();
  });

  it("requested on a marked *_test DB: the middleware starts the mode itself and records the ROUTE TEMPLATE", async () => {
    process.env[RLS_OBSERVATION_MODE_ENV] = "1";
    process.env[RLS_OBSERVATION_OUT_ENV] = OUT;
    process.env[RLS_RUNTIME_REGISTRY_OUT_ENV] = REG;
    const pg = pool("gp_mercur_test", "live");
    let acquired: Promise<unknown> | undefined;
    await observedSurfaceMiddleware(req(pg, "get", "/store/vouchers/SECRET-CODE-1234?x=1"), {} as never, (err?: unknown) => {
      expect(err).toBeUndefined();
      acquired = pg.client.acquireConnection();
    });
    await acquired;
    await observedSurfaceMiddleware(req(pg, "post", "/hooks/notifications/brevo/tok_abc123"), {} as never, () => {
      acquired = pg.client.acquireConnection();
    });
    await acquired;
    const frag = JSON.parse(readFileSync(OUT, "utf8"));
    const names = frag.surfaces.map((s: { name: string }) => s.name);
    expect(names).toEqual(["route:GET /store/vouchers/:code", "route:POST /hooks/notifications/brevo/:token"]);
    expect(JSON.stringify(frag)).not.toMatch(/SECRET-CODE|tok_abc123/);
    expect(frag.meta.database).toBe("gp_mercur_test");
    expect(existsSync(REG)).toBe(true);
    // the guard ran once per pool, not per request
    expect(pg.raw.mock.calls.filter(([q]) => String(q).includes("current_database"))).toHaveLength(1);
  });

  it("requested on a non-*_test DB: KU-53.9 refusal is sticky, every request gets the error, nothing is observed", async () => {
    process.env[RLS_OBSERVATION_MODE_ENV] = "1";
    process.env[RLS_OBSERVATION_OUT_ENV] = OUT + ".refused";
    const pg = pool("gp_mercur", "live");
    for (let i = 0; i < 2; i++) {
      const next = jest.fn();
      await observedSurfaceMiddleware(req(pg, "GET", "/admin/stores"), {} as never, next);
      expect(next).toHaveBeenCalledWith(expect.any(RlsObservationModeRefusedError));
    }
    // fix round 2 (fail-closed): the refusal installs the ORDINARY enforcing hook —
    // a context-less acquire (job/subscriber path) is still refused, never served bare.
    await expect(pg.client.acquireConnection()).rejects.toBeInstanceOf(RlsMarketContextRequiredError);
    expect(existsSync(OUT + ".refused")).toBe(false);
  });

  it("real Express mount: req.path is '/' but the name keeps the full template (R-2)", async () => {
    // eslint-disable-next-line @typescript-eslint/no-var-requires
    const express = require("express");
    const app = express();
    let seen = "";
    app.use("/admin/*", (r: never, res: { end(s: string): void }) => {
      seen = `${(r as { path: string }).path}|${observedSurfaceName(r)}`;
      res.end("ok");
    });
    const server = app.listen(0);
    const port = (server.address() as { port: number }).port;
    await new Promise<void>((done) => require("http").get(`http://127.0.0.1:${port}/admin/stores?x=1`, (res: { resume(): void; on(e: string, f: () => void): void }) => { res.resume(); res.on("end", done); }));
    server.close();
    expect(seen).toBe("/|route:GET /admin/stores");
  });

  it("unknown path: NO literal segment is written, lowercase words included (R-4, fix round 2)", () => {
    expect(routeTemplateFor("get", "/store/unknown-thing/ABCdef_123/tok")).toBe("route:GET <unmatched:4>");
    expect(routeTemplateFor("get", "/zz/mysecret")).toBe("route:GET <unmatched:2>");
    expect(routeTemplateFor("post", "/webhooks/stripe")).toBe("route:POST /webhooks/stripe");
  });

  it("match is case-insensitive like the Express router: an upper-case path never leaks a segment (fix round 2)", () => {
    expect(routeTemplateFor("get", "/STORE/vouchers/mysecret")).toBe("route:GET /store/vouchers/:code");
    expect(routeTemplateFor("get", "/Store/Vouchers/mysecret/")).toBe("route:GET /store/vouchers/:code");
    expect(routeTemplateFor("get", "/STORE/nothing/mysecret")).not.toMatch(/mysecret|nothing/i);
  });

  it("carries /webhooks/*, /v1/* and /security-gates/* (R-5)", () => {
    for (const p of ["/webhooks/*", "/v1/*", "/security-gates/*"]) expect(OBSERVED_SURFACE_PREFIXES).toContain(p);
  });
});

describe("runtime surface registry producer (AC5, R-3)", () => {
  it("lists route templates per exported method and registered workflows (jobs excluded)", () => {
    const dir = mkdtempSync(join(tmpdir(), "gp-reg-"));
    mkdirSync(join(dir, "store", "vouchers", "[code]"), { recursive: true });
    writeFileSync(join(dir, "store", "vouchers", "[code]", "route.ts"), "");
    mkdirSync(join(dir, "_private"), { recursive: true });
    writeFileSync(join(dir, "_private", "route.ts"), "");
    const reg = collectRuntimeSurfaceRegistry({ adminCoreRollout: "off",
      sources: [{ producer: "gp", dir }],
      loadMethods: () => ["GET", "POST"],
      surfaceSources: [],
      workflows: { getWorkflows: () => new Map([["gp-fail-payment-workflow", {}], ["job-sweeper", {}]]) },
    });
    expect(reg.surfaces).toEqual([
      "job:sweeper",
      "route:GET /store/vouchers/:code",
      "route:POST /store/vouchers/:code",
      "workflow:gp-fail-payment-workflow",
    ]);
    expect(reg.routes_source).toBe("file_scan");
  });

  it("fix round 2: routes from the PROCESS router, jobs as job:<name>, subscribers from the event bus map", () => {
    const dir = mkdtempSync(join(tmpdir(), "gp-reg-r2-"));
    mkdirSync(join(dir, "store", "vouchers", "[code]"), { recursive: true });
    writeFileSync(join(dir, "store", "vouchers", "[code]", "route.ts"), "");
    const reg = collectRuntimeSurfaceRegistry({ adminCoreRollout: "off",
      sources: [{ producer: "gp", dir }],
      loadMethods: () => ["GET", "POST"],
      surfaceSources: [],
      router: {
        stack: [
          { route: undefined },
          { route: { path: "/store/vouchers/:code", methods: { get: true, post: true } } },
          { route: { path: "/admin/x", methods: { _all: true } } },
        ],
      },
      workflows: { getWorkflows: () => new Map([["job-alert-evaluator", {}], ["wf-a", {}]]) },
      eventBus: { eventToSubscribersMap: new Map([["order.placed", [{ id: "commission-audit-log" }, { id: "x" }]], ["e2", [{ id: "x" }]]]) },
    });
    expect(reg.routes_source).toBe("process_router");
    expect(reg.surfaces).toEqual([
      "job:alert-evaluator",
      "route:GET /store/vouchers/:code",
      "route:POST /store/vouchers/:code",
      "subscriber:commission-audit-log",
      "subscriber:x",
      "workflow:wf-a",
    ]);
    expect(reg.not_captured).toEqual([]);
  });

  it("fix round 2: a route module that fails to import is a NAMED producer error, never a silent []", () => {
    const dir = mkdtempSync(join(tmpdir(), "gp-reg-bad-"));
    mkdirSync(join(dir, "store", "broken"), { recursive: true });
    writeFileSync(join(dir, "store", "broken", "route.js"), "throw new Error('boom')\n");
    expect(() =>
      collectRuntimeSurfaceRegistry({ adminCoreRollout: "off", sources: [{ producer: "gp", dir }], workflows: null, eventBus: null })
    ).toThrow(RuntimeRegistryProducerError);
    expect(() =>
      collectRuntimeSurfaceRegistry({ adminCoreRollout: "off", sources: [{ producer: "gp", dir }], workflows: null, eventBus: null })
    ).toThrow(/route_module_import_failed.*broken/);
  });

  it("fix round 3 (MEDIUM): middlewares registered WITH a method (real Express stack) are not routes and never name a request", () => {
    // eslint-disable-next-line @typescript-eslint/no-var-requires
    const express = require("express");
    const app = express();
    const mw = (_r: unknown, _s: unknown, n: () => void) => n();
    // ApiLoader order: middlewares first (`app[method](matcher, mw)`), then the file routes.
    app.post("/auth/user/emailpass", mw);
    app.post("/admin/vendors/*", mw);
    app.get("/admin/views/*/columns", mw);
    app.post("/auth/:actor_type/:auth_provider", mw);
    const router = app._router ?? app.router;
    const dir = mkdtempSync(join(tmpdir(), "gp-reg-r3-"));
    mkdirSync(join(dir, "auth", "[actor_type]", "[auth_provider]"), { recursive: true });
    writeFileSync(join(dir, "auth", "[actor_type]", "[auth_provider]", "route.ts"), "");
    const reg = collectRuntimeSurfaceRegistry({ adminCoreRollout: "off",
      router,
      sources: [{ producer: "medusa", dir }],
      loadMethods: () => ["POST"],
      workflows: null,
      eventBus: null,
    });
    expect(reg.surfaces).toEqual(["route:POST /auth/:actor_type/:auth_provider"]);
    // without the filter the middleware layers WOULD be counted (the defect being fixed)
    expect(routesFromRouter(router).map((r) => r.pattern)).toContain("/auth/user/emailpass");
    // naming: templates from the process router filtered by the REAL file routes of core + GP
    setRouteTemplates(routesFromRouter(router, filePatternFilter()).map((r) => r.pattern));
    try {
      expect(routeTemplateFor("post", "/auth/user/emailpass")).toBe("route:POST /auth/:actor_type/:auth_provider");
    } finally {
      setRouteTemplates(null);
    }
  });
});

describe("fail-closed after the observation hook is installed (fix round 3, LOW)", () => {
  const savedEnv = { ...process.env };
  afterEach(() => {
    process.env = { ...savedEnv };
    setRouteTemplates(null);
  });

  it("start fails AFTER install (registry write) ⇒ the installed hook enforces: context-less acquire refused", async () => {
    _resetRlsPoolHook();
    _resetObservationStarts();
    const base = mkdtempSync(join(tmpdir(), "gp-obs-late-"));
    const blocker = join(base, "not-a-dir");
    writeFileSync(blocker, "x");
    process.env[RLS_OBSERVATION_MODE_ENV] = "1";
    process.env[RLS_OBSERVATION_OUT_ENV] = join(base, "observation.json");
    process.env[RLS_RUNTIME_REGISTRY_OUT_ENV] = join(blocker, "sub", "registry.json"); // ENOTDIR after install
    const connection = { query: jest.fn(), end: jest.fn() };
    const client = {
      acquireConnection: jest.fn().mockResolvedValue(connection),
      releaseConnection: jest.fn(),
      destroyRawConnection: jest.fn(),
    };
    const raw = jest.fn(async (sql: string) =>
      sql.includes("current_database") ? { rows: [{ name: "gp_mercur_test" }] } : { rows: [{ stack_role: "live" }] }
    );
    const pg = { client, raw };
    const next = jest.fn();
    await observedSurfaceMiddleware(
      { method: "GET", originalUrl: "/admin/stores", path: "/", scope: { resolve: () => pg } } as never,
      {} as never,
      next
    );
    expect(next).toHaveBeenCalledWith(expect.objectContaining({ code: "ENOTDIR" }));
    // the observation fragment was written ⇒ the observation hook WAS installed before the failure
    expect(existsSync(join(base, "observation.json"))).toBe(true);
    await expect(pg.client.acquireConnection()).rejects.toBeInstanceOf(RlsMarketContextRequiredError);
  });
});
