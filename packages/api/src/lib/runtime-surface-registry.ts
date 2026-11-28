/**
 * v1.17.0 Story 3.1 (AC1, AC5; AD-53 rules 1-2; fix round 1 R-2/R-3/R-4):
 * runtime surface registry of the backend process.
 *
 * Two jobs, one source of truth:
 *  1. `routeTemplateFor(method, url)` turns a concrete request URL into the
 *     ROUTE TEMPLATE (`route:GET /store/vouchers/:code`) — never the concrete
 *     path, which may carry voucher codes, consent tokens or the Brevo webhook
 *     path token (R-4). The name joins 1:1 with `startowy.json`.
 *  2. `collectRuntimeSurfaceRegistry()` is the producer of the runtime
 *     registry (R-3): the route files the ApiLoader of THIS process loads
 *     (same source dirs, same `[param]` -> `:param` rule as the framework's
 *     `RoutesLoader.createRoutePath`, HTTP methods read from the loaded module
 *     exports) plus every workflow registered in `WorkflowManager`.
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

function methodsFromModule(file: string): string[] {
  try {
    // eslint-disable-next-line @typescript-eslint/no-var-requires
    const mod = require(file) as Record<string, unknown>;
    return HTTP_METHODS.filter((m) => typeof mod[m] === "function");
  } catch {
    return [];
  }
}

// ── route template matching ────────────────────────────────────────────────

type CompiledRoute = { pattern: string; re: RegExp; params: number; statics: number };

function compile(pattern: string): CompiledRoute {
  const segs = pattern.split("/").filter(Boolean);
  const body = segs.map((s) => (s.startsWith(":") ? "[^/]+" : s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"))).join("/");
  return {
    pattern,
    re: new RegExp(`^/${body}/?$`),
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

/** A segment kept verbatim when no template matched: lowercase words only, everything else masked. */
const SAFE_SEGMENT_RE = /^[a-z][a-z-]{0,39}$/;

export function pathOf(url: string): string {
  const p = (url || "/").split("?")[0].split("#")[0];
  return p.startsWith("/") ? p : `/${p}`;
}

/**
 * Route template of a request, `route:<METHOD> <pattern>`. Unknown path ⇒
 * every segment that is not a plain lowercase word becomes `:param`, so a
 * concrete identifier or secret never reaches the observation fragment.
 */
export function routeTemplateFor(method: string | undefined, url: string): string {
  const m = (method ?? "GET").toUpperCase();
  const path = pathOf(url);
  const hit = templates().find((r) => r.re.test(path));
  if (hit) return `route:${m} ${hit.pattern}`;
  const masked = "/" + path.split("/").filter(Boolean).map((s) => (SAFE_SEGMENT_RE.test(s) ? s : ":param")).join("/");
  return `route:${m} ${masked}`;
}

// ── registry producer ──────────────────────────────────────────────────────

export type RuntimeRegistry = {
  schema: typeof RUNTIME_REGISTRY_SCHEMA;
  producer: "backend process (observation mode start)";
  surfaces: string[];
  counts: Record<string, number>;
  not_captured: string[];
};

type WorkflowRegistryLike = { getWorkflows(): Map<string, unknown> | { keys(): Iterable<string> } };

function defaultWorkflowRegistry(): WorkflowRegistryLike | null {
  try {
    // eslint-disable-next-line @typescript-eslint/no-var-requires
    return (require("@medusajs/framework/orchestration") as { WorkflowManager: WorkflowRegistryLike }).WorkflowManager;
  } catch {
    return null;
  }
}

export function collectRuntimeSurfaceRegistry(
  opts: {
    sources?: RouteSourceDir[];
    loadMethods?: (file: string) => string[];
    workflows?: WorkflowRegistryLike | null;
  } = {}
): RuntimeRegistry {
  const routes = scanRouteFiles(opts.sources ?? defaultRouteSourceDirs(), opts.loadMethods);
  const names = new Set<string>();
  const counts: Record<string, number> = {};
  const bump = (k: string) => (counts[k] = (counts[k] ?? 0) + 1);
  for (const r of routes) {
    for (const m of r.methods) {
      names.add(`route:${m} ${r.pattern}`);
      bump(`${r.producer}:route`);
    }
  }
  const wf = opts.workflows === undefined ? defaultWorkflowRegistry() : opts.workflows;
  const notCaptured = ["subscriber (event bus map is not enumerable across providers — DW-15-476)"];
  if (wf) {
    for (const id of wf.getWorkflows().keys()) {
      // Scheduled jobs register as `job-<name>` workflows; their population entry is `job:*`
      // (static inventory by file), so they are not part of the workflow class.
      if (id.startsWith("job-")) continue;
      names.add(`workflow:${id}`);
      bump("workflow");
    }
  } else {
    notCaptured.push("workflow (WorkflowManager unavailable)");
  }
  return {
    schema: RUNTIME_REGISTRY_SCHEMA,
    producer: "backend process (observation mode start)",
    surfaces: [...names].sort(),
    counts: Object.fromEntries(Object.entries(counts).sort()),
    not_captured: notCaptured,
  };
}
