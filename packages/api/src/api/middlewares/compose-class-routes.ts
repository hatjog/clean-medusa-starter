/**
 * v1.17.0 Story 3.1 (FR-2, AD-53): layout of middleware registration per
 * surface class. Every FR-2 story adds its own `api/middlewares/<klasa>.ts`
 * exporting a `ClassRouteModule`, lists it in `./classes.ts`, and never edits
 * another class module. `api/middlewares.ts` only imports and glues them.
 */
import type { MiddlewareRoute } from "@medusajs/framework/http";

export type ClassRouteModule = {
  /** Surface class name — the same as the file name `<klasa>.ts`. */
  readonly className: string;
  readonly routes: readonly MiddlewareRoute[];
};

export class ClassRouteCompositionError extends Error {
  constructor(message: string) {
    super(`middleware class composition: ${message}`);
    this.name = "ClassRouteCompositionError";
  }
}

const CLASS_NAME_RE = /^[a-z][a-z0-9-]*$/;

/** Sum of the class modules, in list order; duplicate or malformed classes fail. */
export function composeClassRoutes(modules: readonly ClassRouteModule[]): MiddlewareRoute[] {
  const seen = new Set<string>();
  const out: MiddlewareRoute[] = [];
  for (const m of modules) {
    if (!CLASS_NAME_RE.test(m.className)) throw new ClassRouteCompositionError(`invalid class name '${m.className}'`);
    if (seen.has(m.className)) throw new ClassRouteCompositionError(`duplicate class '${m.className}'`);
    seen.add(m.className);
    if (!m.routes.length) throw new ClassRouteCompositionError(`class '${m.className}' registers no routes`);
    for (const r of m.routes) {
      if (!r.matcher) throw new ClassRouteCompositionError(`class '${m.className}' has a route without matcher`);
      out.push(r);
    }
  }
  return out;
}
