import type { MedusaRequest } from "@medusajs/framework/http"
import { parse } from "node:url"

/** Full request target, also inside an Express app.use mount. Decode once. */
export function requestPath(req: MedusaRequest): string {
  const r = req as MedusaRequest & { originalUrl?: string; baseUrl?: string; path?: string }
  const raw = r.originalUrl ?? `${r.baseUrl ?? ""}${r.path ?? r.url ?? ""}`
  // Express/parseurl uses the legacy parser for absolute-form. WHATWG URL
  // removes dot segments, but Express may match them as route parameters.
  // Keep those segments so a protected family can never lose its prefix.
  return decodeURIComponent(parse(raw).pathname ?? "/").replace(/\/+/g, "/").replace(/\/$/, "").toLowerCase()
}
