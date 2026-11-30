// Snapshot wyłącznie ze źródeł populacji; nie jest dowodem rejestru runtime.
const fs = require("node:fs")
const path = require("node:path")
const crypto = require("node:crypto")
require("ts-node/register/transpile-only")
const { REQUIRED_CORE_DISPOSITIONS } = require("../packages/api/src/lib/boot/core-boot-dispositions")
const root = path.resolve(__dirname, "../../..")
const dir = path.join(root, "_bmad-output/releases/v1.17.0/implementation-artifacts/evidence/populacje/sm-1-powierzchnie.d")
const target = path.resolve(__dirname, "../packages/api/src/lib/boot/core-runtime-inventory.json")
function buildInventory(source = fs.readFileSync(path.join(dir, "startowy.json")),
  fragment = fs.readFileSync(path.join(dir, "admin-core.json"))) {
  const rules = JSON.parse(fragment).surfaces
  const declared = [], pending = []
  const matches = (rule, surface) => {
    const sel = rule.template?.selector ?? {}
    if (sel.names?.length) return sel.names.includes(surface.name)
    return sel.classes?.includes(surface.class) && surface.detail?.producers?.some(p => sel.producers_any?.includes(p))
  }
  // Nieznana dziewiąta powierzchnia nie może zniknąć za zamkniętą listą ośmiu.
  for (const surface of JSON.parse(source).surfaces) {
    if (surface.disposition?.kind !== "pending" || surface.disposition?.assigned_to !== "3.3" ||
      !surface.detail?.producers?.some(p => ["medusa", "mercur", "core-flows"].includes(p))) continue
    const named = rules.filter(r => r.template?.selector?.names?.length && matches(r, surface))
    const hits = named.length ? named : rules.filter(r => !r.template?.selector?.names?.length && matches(r, surface))
    if (hits.length !== 1 || !["adr_exception", "context_carrier"].includes(hits[0].disposition?.kind)) pending.push(surface.name)
  }
  function inspect(name, value) {
    if (!value || typeof value !== "object" || Array.isArray(value)) return
    if (["pending", "not_implemented"].includes(value.status)) pending.push(name)
    if (value.status === "declared" && !REQUIRED_CORE_DISPOSITIONS.includes(name)) pending.push(name)
    for (const [key, child] of Object.entries(value)) inspect(name + "." + key, child)
  }
  for (const rule of rules) {
    if (/^(route|job|subscriber):/.test(rule.name) &&
      !["adr_exception", "context_carrier"].includes(rule.disposition?.kind)) pending.push(rule.name)
    if (rule.disposition?.kind === "pending") pending.push(rule.name)
    inspect(rule.name, rule.template)
  }
  for (const name of REQUIRED_CORE_DISPOSITIONS) {
    const [ruleName, ...keys] = name.split(".")
    const rule = rules.find(r => r.name === ruleName)
    let template = rule?.template
    for (const key of keys) template = template?.[key]
    if (rule?.disposition?.kind !== "adr_exception" || !["declared", "implemented"].includes(template?.status)) {
      pending.push(name); continue
    }
    for (const file of template.static_evidence ?? []) {
      if (!fs.statSync(path.join(root, file)).isFile()) throw new Error("GP_CORE_STATIC_EVIDENCE_MISSING")
    }
    declared.push({ name, ...rule.disposition, mechanism: template.mechanism, status: template.status,
      static_evidence: template.static_evidence, live_status: template.live_status })
  }
  return {
    runtime_load_conditions: rules.find(r => r.name === "admin-core:runtime-load-conditions")?.template?.runtime_load_conditions ?? {},
    source: "startowy.json + admin-core.json (v1.17.0)",
    source_sha256: crypto.createHash("sha256").update(source).update(fragment).digest("hex"),
    surfaces: [...new Set([...JSON.parse(source).surfaces, ...rules].map(s => s.name).filter(n => /^(route|job|subscriber):/.test(n)).concat(
      Object.keys(rules.find(r => r.name === "admin-core:runtime-load-conditions")?.template?.runtime_load_conditions ?? {})))].sort(),
    pending_dispositions: [...new Set(pending)].sort(), declared_dispositions: declared,
  }
}
if (require.main === module) {
  const expected = JSON.stringify(buildInventory(), null, 2) + "\n"
  if (process.argv.includes("--check")) {
    if (fs.readFileSync(target, "utf8").replace(/\r\n/g, "\n") !== expected) throw new Error("GP_CORE_RUNTIME_INVENTORY_DRIFT")
    process.stdout.write("core runtime inventory: źródła i dowody statyczne zgodne\n")
  } else if (process.argv.includes("--write")) fs.writeFileSync(target, expected)
  else throw new Error("Użyj --check albo --write")
}
module.exports = { buildInventory }
