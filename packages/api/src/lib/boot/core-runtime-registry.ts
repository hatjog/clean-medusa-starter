/** Jedyny producent F5; awaria evidence nie przerywa ruchu ani uwierzytelnienia. */
import { mkdirSync, writeFileSync } from "node:fs"
import { dirname } from "node:path"
import { ContainerRegistrationKeys as Keys, Modules } from "@medusajs/framework/utils"
import { collectRuntimeSurfaceRegistry, RUNTIME_REGISTRY_SCHEMA } from "../runtime-surface-registry"
import { isRlsPoolHookInstalled } from "../rls-pool-hook"
import inventory from "./core-runtime-inventory.json"
import type { CoreDeclaration } from "./core-boot-dispositions"

type Container = { resolve: (key: string) => any }
type RuntimeInventory = {
  source: string; source_sha256: string; surfaces: string[]; pending_dispositions: string[]
  declared_dispositions?: CoreDeclaration[]
}
const closedSubscribers = new Set(["subscriber:mercur:payout-webhook", "subscriber:medusa:configurable-notifications"])
export function expectedModeSurfaces(names: readonly string[], workerMode: string): string[] {
  if (!["shared", "server", "worker"].includes(workerMode)) throw new Error("GP_RUNTIME_WORKER_MODE_INVALID")
  return names.filter(n => !closedSubscribers.has(n) &&
    (n.startsWith("route:") ? workerMode !== "worker" : n.startsWith("job:") ? workerMode !== "server" : n.startsWith("subscriber:")))
}

export function publishCoreRuntimeRegistry(container: Container, app: any,
  rejected: Array<{ subscriberId: string; event: string }>, deps: {
    collect: typeof collectRuntimeSurfaceRegistry; inventory: RuntimeInventory; out?: string; runId?: string
  } = {
    collect: collectRuntimeSurfaceRegistry,
    inventory,
    out: process.env.GP_RLS_HOOK_RUNTIME_REGISTRY_OUT,
    runId: process.env.GP_RLS_HOOK_RUNTIME_REGISTRY_RUN_ID,
  }): void {
  if (!deps.out) return
  // Reader owns the ADR-277 env exception; load only when publishing F5.
  const { readAdminCoreRollout } = require("../../api/middlewares/admin-core") as typeof import("../../api/middlewares/admin-core")
  let doc: Record<string, unknown> = { schema: RUNTIME_REGISTRY_SCHEMA, pid: process.pid,
    capture_run_id: deps.runId ?? null,
    hook_installed: false, phase: "post_registration", admin_core_rollout: readAdminCoreRollout(),
    rejected_subscribers: rejected, pending_dispositions: deps.inventory.pending_dispositions,
    declared_dispositions: deps.inventory.declared_dispositions ?? [] }
  try {
    const workerMode = container.resolve(Keys.CONFIG_MODULE)?.projectConfig?.workerMode
    const expected = expectedModeSurfaces(deps.inventory.surfaces, workerMode)
    const db = container.resolve(Keys.PG_CONNECTION)
    doc.hook_installed = isRlsPoolHookInstalled(db)
    doc.workerMode = workerMode
    const registry = deps.collect({
      router: workerMode === "worker" ? (app?._router ?? { stack: [] }) : app?._router,
      eventBus: container.resolve(Modules.EVENT_BUS),
      adminCoreRollout: readAdminCoreRollout(),
    })
    const observed = new Set(registry.surfaces.filter(n => /^(route|job|subscriber):/.test(n)))
    const allowed = new Set(expected)
    const missing = expected.filter(n => !observed.has(n)).sort()
    const unexpected = [...observed].filter(n => !allowed.has(n)).sort()
    doc = { ...doc, ...registry, producer: "ADR-276 F5", phase: "post_registration", missing, unexpected,
      inventory_sha256: deps.inventory.source_sha256,
      counts_by_kind: Object.fromEntries(["route", "subscriber", "job"].map(kind => [kind, [...observed].filter(n => n.startsWith(kind + ":")).length])),
      incomplete: missing.length > 0 || unexpected.length > 0 || !!registry.not_captured.length ||
        !doc.hook_installed || !deps.runId || deps.inventory.pending_dispositions.length > 0 }
  } catch {
    // Nie zapisuj obcych komunikatów: mogą zawierać URI, SQL albo token.
    doc.producer_error = { reason: "post_registration_capture_failed" }
  }
  try {
    mkdirSync(dirname(deps.out), { recursive: true })
    writeFileSync(deps.out, JSON.stringify(doc, null, 2) + "\n", "utf8")
  } catch {
    // Ta sama semantyka dla błędu zapisu: brak evidence oznacza NEEDS-LIVE-RUN.
    try { container.resolve(Keys.LOGGER)?.error?.("GP_RUNTIME_REGISTRY_WRITE_FAILED") } catch { /* logger opcjonalny */ }
  }
}
