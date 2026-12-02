import path from "node:path"
import { withMercur } from "@mercurjs/core/with-mercur"

// Zakres pomiaru ogranicza pozostałe moduły, ale zachowuje CAŁY rzeczywisty
// wpis voucher (resolve, disable, options). MedusaAppLoader rozwiązuje jego
// rzeczywisty index.ts: nie kopiujemy listy loaderów ani service do fixture.
const backendConfig = require("../../../medusa-config")
const modules = Array.isArray(backendConfig.modules) ? backendConfig.modules :
  Object.entries(backendConfig.modules).map(([key, value]) => ({ key, ...(value as object) }))
const voucherModules = modules.filter((module: any) => module.key === "voucher")
if (voucherModules.length !== 1) throw new Error("GP_BOOT_VOUCHER_CONFIG_MISSING")

module.exports = withMercur({
  admin: { disable: true },
  projectConfig: {
    databaseUrl: process.env.DATABASE_URL,
    workerMode: process.env.MEDUSA_WORKER_MODE === "worker" ? "worker" : "server",
    databaseDriverOptions: { connection: { ssl: false }, pool: { min: 0, max: 4 } },
    http: { storeCors: "http://localhost", adminCors: "http://localhost", authCors: "http://localhost",
      jwtSecret: "story37-isolated-fixture", cookieSecret: "story37-isolated-fixture" },
  },
  modules: [
    { key: "workflows", resolve: "@medusajs/medusa/workflow-engine-inmemory",
      options: { database: { clientUrl: process.env.GP_WORKFLOW_ENGINE_DATABASE_URL,
        pool: { min: 0, max: 4 }, driverOptions: { connection: { application_name: "gp-workflow-engine" } } } } },
    { key: "auth", resolve: "@medusajs/medusa/auth", options: {
      providers: [{ resolve: "@medusajs/medusa/auth-emailpass", id: "emailpass" }],
      database: { clientUrl: process.env.GP_AUTH_IDENTITY_DATABASE_URL,
        pool: { min: 0, max: 4 }, driverOptions: { connection: { application_name: "gp-auth-identity" } } } } },
    { key: "event_bus", resolve: path.join(__dirname, "event-bus") },
    ...voucherModules,
    { key: "admin_ui", resolve: "@mercurjs/core/modules/admin-ui", options: { disable: true } },
    { key: "vendor_ui", resolve: "@mercurjs/core/modules/vendor-ui", options: { disable: true } },
  ],
})
