/**
 * v1.17.0 Story 3.1 (AC1, AC5; AD-53 rules 1-2; fix round 1 R-2/R-3/R-4):
 * runtime surface registry of the backend process.
 *
 * Two jobs, one source of truth:
 *  1. `routeTemplateFor(method, url)` turns a concrete request URL into the
 *     ROUTE TEMPLATE (`route:GET /store/vouchers/:code`) — never the concrete
 *     path, which may carry voucher codes, consent tokens or the Brevo webhook
 *     path token (R-4). The name joins 1:1 with `startowy.json`.
 *  Fix round 3: router layers count only when they are FILE routes (middlewares
 *  registered with a method are not), and jobs/subscribers carry the inventory
 *  name `job:<producer>:<file stem>` / `subscriber:<producer>:<file stem>`.
 *  2. `collectRuntimeSurfaceRegistry()` is the producer of the runtime
 *     registry (R-3; fix round 2): the route layers of THIS process's Express
 *     router (`app._router.stack`, registered by the ApiLoader), every workflow
 *     and scheduled job (`job-<name>` -> `job:<name>`) in `WorkflowManager` and
 *     every subscriber id in the event bus subscriber map. Without a router at
 *     hand it falls back to a file scan (`routes_source: file_scan`, named in
 *     `not_captured`); a route module that fails to import is a named
 *     `RuntimeRegistryProducerError`, never a silent empty method list.
 */
import { existsSync, readdirSync, statSync } from "node:fs";
import { dirname, join, relative, sep } from "node:path";

export const RUNTIME_REGISTRY_SCHEMA = "gp.sm1.runtime-registry/1";
const HTTP_METHODS = ["GET", "POST", "PUT", "PATCH", "DELETE", "OPTIONS", "HEAD"] as const;
const ROUTE_FILE_RE = /^route\.(js|ts)$/;

export type RouteSourceDir = { producer: string; dir: string };
export type RuntimeRoute = { pattern: string; methods: string[]; file: string; producer: string };

function resolvePackageDir(pkg: string): string | null {
  try {
    return dirname(require.resolve(`${pkg}/package.json`));
  } catch {
    return null;
  }
}

/** The api source dirs the ApiLoader of this process loads (GP project + core + Mercur plugin). */
export function defaultRouteSourceDirs(): RouteSourceDir[] {
  const out: RouteSourceDir[] = [{ producer: "gp", dir: join(__dirname, "..", "api") }];
  const medusa = resolvePackageDir("@medusajs/medusa");
  if (medusa) out.push({ producer: "medusa", dir: join(medusa, "dist", "api") });
  const mercur = resolvePackageDir("@mercurjs/core");
  if (mercur) out.push({ producer: "mercur", dir: join(mercur, ".medusa", "server", "src", "api") });
  return out;
}

function walk(dir: string, acc: string[]): void {
  for (const name of readdirSync(dir).sort()) {
    if (name === "node_modules" || name === "__tests__") continue;
    const p = join(dir, name);
    const st = statSync(p);
    if (st.isDirectory()) walk(p, acc);
    else if (ROUTE_FILE_RE.test(name)) acc.push(p);
  }
}

/** Same rule as `RoutesLoader.createRoutePath`; `_`-prefixed segments are not routes. */
export function routePatternFromRelative(rel: string): string | null {
  const segments = rel.split(sep).join("/").split("/").slice(0, -1).filter(Boolean);
  if (segments.some((s) => s.startsWith("_"))) return null;
  return "/" + segments.map((s) => s.replace(/^\[(.+)\]$/, ":$1")).join("/");
}

export function scanRouteFiles(
  sources: RouteSourceDir[],
  loadMethods: (file: string) => string[] = methodsFromModule
): RuntimeRoute[] {
  const out: RuntimeRoute[] = [];
  for (const { producer, dir } of sources) {
    if (!existsSync(dir)) continue;
    const files: string[] = [];
    walk(dir, files);
    for (const file of files) {
      const pattern = routePatternFromRelative(relative(dir, file));
      if (!pattern) continue;
      out.push({ pattern, methods: loadMethods(file), file: relative(dir, file), producer });
    }
  }
  return out;
}

/** Named producer failure (fix round 2): a route module that does not load is never silently `[]`. */
export class RuntimeRegistryProducerError extends Error {
  constructor(
    readonly reason: string,
    readonly files: string[]
  ) {
    super(`runtime surface registry producer: ${reason} (${files.join(", ")})`);
    this.name = "RuntimeRegistryProducerError";
  }
}

function methodsFromModule(file: string): string[] {
  let mod: Record<string, unknown>;
  try {
    // eslint-disable-next-line @typescript-eslint/no-var-requires
    mod = require(file) as Record<string, unknown>;
  } catch (error) {
    throw new RuntimeRegistryProducerError(`route_module_import_failed: ${(error as Error).message}`, [file]);
  }
  return HTTP_METHODS.filter((m) => typeof mod[m] === "function");
}

// ── route template matching ────────────────────────────────────────────────

type CompiledRoute = { pattern: string; re: RegExp; params: number; statics: number };

function compile(pattern: string): CompiledRoute {
  const segs = pattern.split("/").filter(Boolean);
  const body = segs.map((s) => (s.startsWith(":") ? "[^/]+" : s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"))).join("/");
  return {
    pattern,
    // Express routers are case-insensitive by default (`caseSensitive: false`): so is the match (fix round 2).
    re: new RegExp(`^/${body}/?$`, "i"),
    params: segs.filter((s) => s.startsWith(":")).length,
    statics: segs.filter((s) => !s.startsWith(":")).length,
  };
}

let compiledCache: CompiledRoute[] | null = null;

export function setRouteTemplates(patterns: readonly string[] | null): void {
  compiledCache = patterns === null ? null : sortCompiled([...new Set(patterns)].map(compile));
}

function sortCompiled(routes: CompiledRoute[]): CompiledRoute[] {
  // Static segments win over params (the framework's RoutesSorter puts "static" before "params").
  return routes.sort((a, b) => a.params - b.params || b.statics - a.statics || a.pattern.localeCompare(b.pattern));
}

function templates(): CompiledRoute[] {
  if (compiledCache === null) {
    const scanned = scanRouteFiles(defaultRouteSourceDirs(), () => []);
    compiledCache = sortCompiled([...new Set(scanned.map((r) => r.pattern))].map(compile));
  }
  return compiledCache;
}

export function pathOf(url: string): string {
  const p = (url || "/").split("?")[0].split("#")[0];
  return p.startsWith("/") ? p : `/${p}`;
}

/**
 * Route template of a request, `route:<METHOD> <pattern>`. Unknown path ⇒
 * `route:<METHOD> <unmatched:N>` (N = segment count): NO literal segment of an
 * unmatched path is ever written, lowercase words included (fix round 2), so a
 * concrete identifier or secret never reaches the observation fragment.
 */
export function routeTemplateFor(method: string | undefined, url: string): string {
  const m = (method ?? "GET").toUpperCase();
  const path = pathOf(url);
  const hit = templates().find((r) => r.re.test(path));
  if (hit) return `route:${m} ${hit.pattern}`;
  return `route:${m} <unmatched:${path.split("/").filter(Boolean).length}>`;
}

// ── registry producer ──────────────────────────────────────────────────────

export type RuntimeRegistry = {
  schema: typeof RUNTIME_REGISTRY_SCHEMA;
  admin_core_rollout: "on" | "off";
  producer: "backend process (observation mode start)";
  /** `process_router`: Express router stack of THIS process; `file_scan`: fallback (no router at hand). */
  routes_source: "process_router" | "file_scan";
  surfaces: string[];
  counts: Record<string, number>;
  not_captured: string[];
};

type WorkflowRegistryLike = { getWorkflows(): Map<string, unknown> | { keys(): Iterable<string> } };
/** Express 4 router (`app._router`): route layers registered by the ApiLoader (`app[method](matcher)`). */
export type RouterLike = {
  stack?: Array<{ route?: { path?: string | string[]; methods?: Record<string, boolean> } }>;
};
/** `AbstractEventBusModuleService.eventToSubscribersMap` (local and redis event bus). */
export type EventBusLike = { eventToSubscribersMap?: Map<unknown, Array<{ id?: string }>> };

function defaultWorkflowRegistry(): WorkflowRegistryLike | null {
  try {
    // eslint-disable-next-line @typescript-eslint/no-var-requires
    return (require("@medusajs/framework/orchestration") as { WorkflowManager: WorkflowRegistryLike }).WorkflowManager;
  } catch {
    return null;
  }
}

/** Keeps a router layer only when (pattern, method) is a FILE route (fix round 3). */
export type RouteFilter = (pattern: string, method: string | null) => boolean;

/**
 * Fix round 3 (MEDIUM): the ApiLoader registers middlewares with a method as
 * `app[method](matcher, handler)` — they show up as route layers too
 * (`POST /auth/user/emailpass`, `POST /admin/vendors/*`). Only the intersection
 * with the file routes of THIS process counts. `method === null` asks about the
 * pattern alone (route templates for naming).
 */
export function fileRouteFilter(routes: RuntimeRoute[]): RouteFilter {
  const byPattern = new Map<string, Set<string>>();
  for (const r of routes) {
    const set = byPattern.get(r.pattern) ?? new Set<string>();
    for (const m of r.methods) set.add(m);
    byPattern.set(r.pattern, set);
  }
  return (pattern, method) => {
    const set = byPattern.get(pattern);
    return !!set && (method === null || set.has(method));
  };
}

/** Route templates (`/store/vouchers/:code`) with methods, read from the loaded router stack. */
export function routesFromRouter(
  router: RouterLike,
  filter?: RouteFilter
): Array<{ pattern: string; methods: string[] }> {
  const out: Array<{ pattern: string; methods: string[] }> = [];
  for (const layer of router.stack ?? []) {
    const route = layer.route;
    if (!route) continue;
    const paths = Array.isArray(route.path) ? route.path : [route.path];
    const methods = Object.keys(route.methods ?? {})
      .filter((k) => route.methods?.[k] && k !== "_all")
      .map((k) => k.toUpperCase())
      .filter((k) => (HTTP_METHODS as readonly string[]).includes(k));
    for (const p of paths) {
      if (typeof p !== "string" || !p.startsWith("/")) continue;
      if (filter && !filter(p, null)) continue;
      const kept = filter ? methods.filter((m) => filter(p, m)) : methods;
      if (filter && !kept.length) continue;
      out.push({ pattern: p, methods: kept });
    }
  }
  return out;
}

/** Route patterns of the file routes (no module import) — the filter for route templates. */
export function filePatternFilter(sources: RouteSourceDir[] = defaultRouteSourceDirs()): RouteFilter {
  const patterns = new Set(scanRouteFiles(sources, () => []).map((r) => r.pattern));
  return (pattern) => patterns.has(pattern);
}

// ── job / subscriber canonical names (fix round 3, HIGH) ────────────────────

/**
 * The static inventory (`startowy.json`) names jobs and subscribers after their
 * FILE: `job:<producer>:<stem>`, `subscriber:<producer>:<stem>` (top-level files,
 * `index` excluded). The process knows them by `config.name` (`job-<name>`
 * workflow) and by `subscriberId` (event bus map). This map joins the two — one
 * canonical name on both sides. An id without a file stays `job:<id>` /
 * `subscriber:<id>`, so KU-53.8 names it instead of hiding it.
 */
export type SurfaceNameMap = { jobs: Map<string, string>; subscribers: Map<string, string> };

export function defaultJobSubscriberSourceDirs(): RouteSourceDir[] {
  const out: RouteSourceDir[] = [{ producer: "gp", dir: join(__dirname, "..") }];
  const medusa = resolvePackageDir("@medusajs/medusa");
  if (medusa) out.push({ producer: "medusa", dir: join(medusa, "dist") });
  const mercur = resolvePackageDir("@mercurjs/core");
  if (mercur) out.push({ producer: "mercur", dir: join(mercur, ".medusa", "server", "src") });
  return out;
}

/** `kebabCase` of `@medusajs/utils` (SubscriberLoader.inferIdentifier). */
export function kebabCase(s: string): string {
  return s
    .replace(/([a-z])([A-Z])/g, "$1-$2")
    .replace(/[\s_]+/g, "-")
    .toLowerCase();
}

/** Same rule as `SubscriberLoader.inferIdentifier`. */
export function subscriberIdOf(stem: string, mod: Record<string, unknown>): string {
  const config = mod.config as { context?: { subscriberId?: string } } | undefined;
  if (config?.context?.subscriberId) return config.context.subscriberId;
  const handler = mod.default as { name?: string } | undefined;
  const name = typeof handler === "function" ? handler.name : undefined;
  if (name && !name.startsWith("_default")) return kebabCase(name);
  return kebabCase(stem);
}

function topLevelModules(dir: string): Array<{ stem: string; file: string }> {
  if (!existsSync(dir)) return [];
  const out: Array<{ stem: string; file: string }> = [];
  for (const name of readdirSync(dir).sort()) {
    if (name.endsWith(".d.ts") || !/\.(ts|js)$/.test(name)) continue;
    const file = join(dir, name);
    if (!statSync(file).isFile()) continue;
    const stem = name.replace(/\.(ts|js)$/, "");
    if (stem === "index") continue;
    out.push({ stem, file });
  }
  return out;
}

function requireModule(file: string): Record<string, unknown> {
  try {
    // eslint-disable-next-line @typescript-eslint/no-var-requires
    return require(file) as Record<string, unknown>;
  } catch (error) {
    throw new RuntimeRegistryProducerError(`surface_module_import_failed: ${(error as Error).message}`, [file]);
  }
}

export function jobSubscriberNameMap(
  sources: RouteSourceDir[] = defaultJobSubscriberSourceDirs(),
  load: (file: string) => Record<string, unknown> = requireModule,
  kinds: { jobs?: boolean; subscribers?: boolean } = { jobs: true, subscribers: true }
): SurfaceNameMap {
  const map: SurfaceNameMap = { jobs: new Map(), subscribers: new Map() };
  const failed: string[] = [];
  const safe = (file: string) => {
    try {
      return load(file);
    } catch (error) {
      if (!(error instanceof RuntimeRegistryProducerError)) throw error;
      failed.push(...error.files);
      return null;
    }
  };
  for (const { producer, dir } of sources) {
    if (kinds.jobs) {
      for (const { stem, file } of topLevelModules(join(dir, "jobs"))) {
        const mod = safe(file);
        const name = (mod?.config as { name?: unknown } | undefined)?.name;
        if (typeof name === "string" && name) map.jobs.set(name, `job:${producer}:${stem}`);
      }
    }
    if (kinds.subscribers) {
      for (const { stem, file } of topLevelModules(join(dir, "subscribers"))) {
        const mod = safe(file);
        if (mod) map.subscribers.set(subscriberIdOf(stem, mod), `subscriber:${producer}:${stem}`);
      }
    }
  }
  if (failed.length) throw new RuntimeRegistryProducerError("surface_module_import_failed", failed);
  return map;
}

export function collectRuntimeSurfaceRegistry(
  opts: {
    adminCoreRollout?: "on" | "off";
    sources?: RouteSourceDir[];
    loadMethods?: (file: string) => string[];
    workflows?: WorkflowRegistryLike | null;
    router?: RouterLike | null;
    eventBus?: EventBusLike | null;
    /** Job/subscriber module dirs (default: GP project + core + Mercur, fix round 3). */
    surfaceSources?: RouteSourceDir[];
    loadModule?: (file: string) => Record<string, unknown>;
  } = {}
): RuntimeRegistry {
  if (opts.adminCoreRollout !== "on" && opts.adminCoreRollout !== "off") {
    throw new RuntimeRegistryProducerError("admin_core_rollout_missing", [])
  }
  const names = new Set<string>();
  const counts: Record<string, number> = {};
  const bump = (k: string) => (counts[k] = (counts[k] ?? 0) + 1);
  const notCaptured: string[] = [];
  let routesSource: RuntimeRegistry["routes_source"];
  if (opts.router?.stack) {
    routesSource = "process_router";
    // Fix round 3: only router layers that are FILE routes (pattern + exported method) count.
    const failedRoutes: string[] = [];
    const loadR = opts.loadMethods ?? methodsFromModule;
    const fileRoutes = scanRouteFiles(opts.sources ?? defaultRouteSourceDirs(), (file) => {
      try {
        return loadR(file);
      } catch (error) {
        if (!(error instanceof RuntimeRegistryProducerError)) throw error;
        failedRoutes.push(...error.files);
        return [];
      }
    });
    if (failedRoutes.length) throw new RuntimeRegistryProducerError("route_module_import_failed", failedRoutes);
    for (const r of routesFromRouter(opts.router, fileRouteFilter(fileRoutes))) {
      for (const m of r.methods) {
        names.add(`route:${m} ${r.pattern}`);
        bump("process:route");
      }
    }
  } else {
    routesSource = "file_scan";
    notCaptured.push("route (process router unavailable — file scan of the ApiLoader source dirs, DW-15-476)");
    const failed: string[] = [];
    const load = opts.loadMethods ?? methodsFromModule;
    const routes = scanRouteFiles(opts.sources ?? defaultRouteSourceDirs(), (file) => {
      try {
        return load(file);
      } catch (error) {
        if (!(error instanceof RuntimeRegistryProducerError)) throw error;
        failed.push(...error.files);
        return [];
      }
    });
    if (failed.length) throw new RuntimeRegistryProducerError("route_module_import_failed", failed);
    for (const r of routes) {
      for (const m of r.methods) {
        names.add(`route:${m} ${r.pattern}`);
        bump(`${r.producer}:route`);
      }
    }
  }
  const wf = opts.workflows === undefined ? defaultWorkflowRegistry() : opts.workflows;
  const map = opts.eventBus?.eventToSubscribersMap;
  const hasMap = !!map && typeof map.values === "function";
  const wfIds = wf ? [...wf.getWorkflows().keys()] : [];
  const needJobs = wfIds.some((id) => id.startsWith("job-"));
  const nameMap =
    needJobs || hasMap
      ? jobSubscriberNameMap(opts.surfaceSources ?? defaultJobSubscriberSourceDirs(), opts.loadModule ?? requireModule, {
          jobs: needJobs,
          subscribers: hasMap,
        })
      : { jobs: new Map<string, string>(), subscribers: new Map<string, string>() };
  if (wf) {
    for (const id of wfIds) {
      // Scheduled jobs register as `job-${config.name}` workflows (JobLoader.register);
      // the canonical name is the inventory's `job:<producer>:<stem>` (fix round 3).
      if (id.startsWith("job-")) {
        const jobName = id.slice("job-".length);
        const canonical = nameMap.jobs.get(jobName);
        names.add(canonical ?? `job:${jobName}`);
        bump(canonical ? "job" : "job:unmapped");
        continue;
      }
      names.add(`workflow:${id}`);
      bump("workflow");
    }
  } else {
    notCaptured.push("workflow and job (WorkflowManager unavailable)");
  }
  if (map && hasMap) {
    const ids = new Set<string>();
    for (const descriptors of map.values()) for (const d of descriptors ?? []) if (d?.id) ids.add(d.id);
    for (const id of ids) {
      const canonical = nameMap.subscribers.get(id);
      names.add(canonical ?? `subscriber:${id}`);
      bump(canonical ? "subscriber" : "subscriber:unmapped");
    }
  } else {
    notCaptured.push("subscriber (event bus subscriber map unavailable)");
  }
  return {
    schema: RUNTIME_REGISTRY_SCHEMA,
    admin_core_rollout: opts.adminCoreRollout,
    producer: "backend process (observation mode start)",
    routes_source: routesSource,
    surfaces: [...names].sort(),
    counts: Object.fromEntries(Object.entries(counts).sort()),
    not_captured: notCaptured,
  };
}
