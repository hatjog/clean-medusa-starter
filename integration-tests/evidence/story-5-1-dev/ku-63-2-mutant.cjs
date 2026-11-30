const fs = require("node:fs")
const path = require("node:path")
const Module = require("node:module")
const assert = require("node:assert/strict")
const root = process.cwd()
const ts = require(path.join(root, "node_modules/typescript"))
require(path.join(root, "node_modules/ts-node/register/transpile-only"))
const file = path.join(root, "packages/api/src/workflows/payment/stripe-payment-audit.ts")
const original = fs.readFileSync(file, "utf8")
const marker = "amount_minor: lineAmountMinor,"
assert.equal(original.split(marker).length - 1, 1, "mutation marker must be unique")
function load(source, suffix) {
  const mod = new Module(file + suffix, module)
  mod.filename = file
  mod.paths = Module._nodeModulePaths(path.dirname(file))
  const js = ts.transpileModule(source, { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, esModuleInterop: true } }).outputText
  mod._compile(js, file)
  return mod.exports
}
async function measure(source, mutant) {
  const api = load(source, mutant ? ".mutant" : ".control")
  const sent = []
  const workflow = new api.StripePaymentAuditWorkflow({}, { emit: async (event) => sent.push(event) })
  const payload = { event_id: "evt_ku_63_2", request_id: "req_ku_63_2", payment_intent_id: "pi_ku_63_2", order_id: "order_ku_63_2", market_id: "bonbeauty", amount_minor: 570, currency: "PLN" }
  const result = {
    event_id: payload.event_id,
    deduplicated: false,
    envelope: { event_type: "payment.captured", outcome: "captured", currency: "PLN" },
    entitlements_all: [
      { entitlement_id: "ent_ku_a", idempotent: false, claim_token: "a", line_amount_minor: 420 },
      { entitlement_id: "ent_ku_b", idempotent: false, claim_token: "b", line_amount_minor: 150 },
    ],
  }
  await workflow.emit(result, payload, new Date("2026-11-29T12:00:00Z"))
  const amounts = sent.filter((event) => event.name === "gp.entitlements.entitlement_issued.v1").map((event) => event.data.payload.amount_minor)
  let rejected = false
  try { assert.deepEqual(amounts, [420, 150]) } catch { rejected = true }
  assert.equal(rejected, mutant)
  return { mutant, observed_amounts: amounts, expected_amounts: [420, 150], result: rejected ? "FAIL_EXPECTED" : "PASS" }
}
;(async () => {
  const control = await measure(original, false)
  const mutant = await measure(original.replace(marker, "amount_minor: payload.amount_minor,"), true)
  process.stdout.write(JSON.stringify({ control, mutant, mutation: "kwota wyplywajaca w kopercie zastapiona kwota PI; bez zmiany warunku", author: "money_pg: niezalezny od autora poprawki" }, null, 2) + "\n")
})().catch((err) => { process.stderr.write(err.stack + "\n"); process.exitCode = 1 })
