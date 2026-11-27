/**
 * v1.17.0 Story 3.1 (AC4, AD-53): middleware registration per surface class.
 * `api/middlewares.ts` glues `CLASS_ROUTE_MODULES` (one `api/middlewares/<klasa>.ts`
 * per class) after its legacy inline routes (migration: DW-15-475).
 */
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";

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
import { ClassRouteCompositionError, composeClassRoutes } from "../compose-class-routes";
import { observedSurfaceMiddleware, observedSurfaceName } from "../observation";
import {
  RLS_OBSERVATION_MODE_ENV,
  RLS_OBSERVATION_OUT_ENV,
  RlsObservationRecorder,
  _resetRlsPoolHook,
  assertRlsObservationModeAllowed,
  installRlsPoolHook,
} from "../../../lib/rls-pool-hook";

const MIDDLEWARES_DIR = join(__dirname, "..");
type Cfg = { routes: Array<{ matcher: unknown; middlewares?: unknown[] }> };

describe("middleware class composition (AC4)", () => {
  it("api/middlewares.ts ends with exactly the sum of the class modules, in list order", () => {
    const routes = (middlewaresConfig as unknown as Cfg).routes;
    const classRoutes = CLASS_ROUTE_MODULES.flatMap((m) => m.routes);
    expect(classRoutes.length).toBeGreaterThan(0);
    const tail = routes.slice(routes.length - classRoutes.length);
    tail.forEach((r, i) => expect(r).toBe(classRoutes[i]));
  });

  it("every class module lives in api/middlewares/<className>.ts", () => {
    for (const m of CLASS_ROUTE_MODULES) {
      expect(existsSync(join(MIDDLEWARES_DIR, `${m.className}.ts`))).toBe(true);
    }
  });

  it("api/middlewares.ts defines no class route itself — it only imports and glues", () => {
    const src = readFileSync(join(MIDDLEWARES_DIR, "..", "middlewares.ts"), "utf8");
    expect(src).toContain('import { CLASS_ROUTE_MODULES } from "./middlewares/classes"');
    expect(src).toContain("...composeClassRoutes(CLASS_ROUTE_MODULES)");
    for (const m of CLASS_ROUTE_MODULES) {
      for (const r of m.routes) {
        // A class matcher must not be re-declared inline (no second truth).
        expect(src).not.toContain(`matcher: "${String(r.matcher)}",\n      middlewares: [observedSurfaceMiddleware`);
      }
    }
    expect(src).not.toContain("observedSurfaceMiddleware");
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

describe("observation surface carrier (AC1 — trasa w zapisie)", () => {
  beforeEach(() => _resetRlsPoolHook());

  it("outside observation mode: pass-through", () => {
    const next = jest.fn();
    observedSurfaceMiddleware({ method: "GET", path: "/admin/stores" } as never, {} as never, next);
    expect(next).toHaveBeenCalledTimes(1);
  });

  it("in observation mode: the context-less acquisition carries the route name", async () => {
    const connection = { query: jest.fn(), end: jest.fn() };
    const client = {
      acquireConnection: jest.fn().mockResolvedValue(connection),
      releaseConnection: jest.fn(),
      destroyRawConnection: jest.fn(),
    };
    const recorder = new RlsObservationRecorder();
    const grant = await assertRlsObservationModeAllowed(
      async (sql) => ({ rows: [sql.includes("current_database") ? { name: "gp_mercur_test" } : { stack_role: "live" }] }),
      { [RLS_OBSERVATION_MODE_ENV]: "1", [RLS_OBSERVATION_OUT_ENV]: "/dev/null" },
      recorder
    );
    installRlsPoolHook({ client }, undefined, { observation: grant });
    let pending: Promise<unknown> | undefined;
    observedSurfaceMiddleware({ method: "get", path: "/admin/stores" } as never, {} as never, () => {
      pending = client.acquireConnection();
    });
    await pending;
    expect(recorder.toFragment().surfaces.map((s) => s.name)).toEqual(["GET /admin/stores"]);
    expect(observedSurfaceName({ method: "post", originalUrl: "/store/carts?x=1" } as never)).toBe("POST /store/carts");
  });
});
