/** ADR-276: decyzja statyczna pozwala na pomiar; brak decyzji blokuje boot. */
export const REQUIRED_CORE_DISPOSITIONS = Object.freeze([
  "admin-core:route-auth", "admin-core:route-auth.per_actor.customer",
  "admin-core:route-auth.per_actor.seller", "admin-core:route-auth.per_actor.user",
  "admin-core:route-auth.other_auth_routes", "admin-core:core-payout-and-notifications",
  "admin-core:workflow-engine", "admin-core:module-loaders",
])

export type CoreDeclaration = {
  name: string; kind: string; adr: string; mechanism: string; status: string;
  static_evidence: string[]; live_status: string
}
export function assertCoreBootDispositions(inventory: {
  pending_dispositions: string[]; declared_dispositions?: CoreDeclaration[]
}): void {
  const declarations = inventory.declared_dispositions ?? []
  if (!Array.isArray(inventory.pending_dispositions) || inventory.pending_dispositions.length ||
      !Array.isArray(declarations) || declarations.length !== REQUIRED_CORE_DISPOSITIONS.length ||
      REQUIRED_CORE_DISPOSITIONS.some(name => declarations.filter(d => d.name === name).length !== 1) ||
      declarations.some(d => d.kind !== "adr_exception" || d.adr !== "ADR-276" ||
        d.mechanism !== (d.name === "admin-core:module-loaders" ? "boot_phase" :
          d.name === "admin-core:core-payout-and-notifications" ? "surface_closed" : "module_dedicated_pool") ||
        !["declared", "implemented"].includes(d.status) || !Array.isArray(d.static_evidence) ||
        !d.static_evidence.length || d.static_evidence.some(e => typeof e !== "string" || !e.trim()) ||
        !["NEEDS-LIVE-RUN", "PASS"].includes(d.live_status))) {
    throw new Error("GP_CORE_BOOT_DISPOSITIONS_PENDING")
  }
}
