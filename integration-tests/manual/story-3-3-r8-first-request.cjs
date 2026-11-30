// Sonda jednostkowa świeżego procesu: prawdziwy Express i hook, kontrolowana pula.
// Nie łączy się z PG i nie używa portu 9002. To nie jest S-1b ani pomiar gp-test.
require("ts-node/register/transpile-only")
const { ContainerRegistrationKeys: Keys, Modules } = require("@medusajs/framework/utils")
const { createCoreBootPhases } = require("../../packages/api/src/lib/boot/core-boot-phases")
const { isRlsPoolHookInstalled } = require("../../packages/api/src/lib/rls-pool-hook")
const express = require("express")
const http = require("node:http")
async function main() {
  const db = { raw: async () => ({ rows: [] }), client: { acquireConnection: async () => ({}), releaseConnection: async () => {} } }
  const bus = { eventToSubscribersMap: new Map(), subscribe() {} }
  const values = { [Keys.PG_CONNECTION]: db, [Modules.EVENT_BUS]: bus,
    [Modules.API_KEY]: { authenticate: async () => false } }
  const container = { resolve: key => values[key] }
  const phases = createCoreBootPhases({ prime: async () => {}, publish() {} })
  phases.f2Begin(container)
  bus.subscribe("payout.webhook_received", () => {}, { subscriberId: "payout-webhook-handler" })
  bus.subscribe("order.created", () => {}, { subscriberId: "configurable-notifications-handler" })
  phases.f2End(container)
  await phases.f3(container)
  if (!process.argv.includes("--skip-f4")) { await phases.f4(container); await phases.ready(container) }
  const app = express()
  app.use(phases.httpGuard(container))
  app.get("/admin/recovery", (_req, res) => res.json({ hook_installed: isRlsPoolHookInstalled(db), pid: process.pid }))
  const server = app.listen(0, "127.0.0.1")
  await new Promise(resolve => server.once("listening", resolve))
  try {
    const result = await new Promise((resolve, reject) => {
      http.get(`http://127.0.0.1:${server.address().port}/admin/recovery`, res => {
        let data = ""; res.on("data", chunk => { data += chunk }); res.on("end", () => resolve({ status: res.statusCode, body: JSON.parse(data) }))
      }).on("error", reject)
    })
    process.stdout.write(JSON.stringify(result) + "\n")
  } finally { await new Promise(resolve => server.close(resolve)) }
}
main().catch(() => { process.stderr.write("GP_FIRST_REQUEST_PROBE_FAILED\n"); process.exitCode = 1 })
