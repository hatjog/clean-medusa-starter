import path from "node:path"
import { withMercur } from "@mercurjs/core/with-mercur"

// The plugin supplies the actual HTTP complete route and split-orders saga.
// This isolated application has no GP startup jobs, Stripe secrets or shared Redis.
module.exports = withMercur({
  projectConfig: {
    databaseUrl: process.env.DATABASE_URL,
    http: {
      storeCors: "http://localhost",
      adminCors: "http://localhost",
      authCors: "http://localhost",
      jwtSecret: "story-8-3-isolated-test",
      cookieSecret: "story-8-3-isolated-test",
    },
  },
  modules: [
    { key: "event_bus", resolve: path.join(__dirname, "event-bus") },
    {
      key: "payment",
      resolve: "@medusajs/payment",
      options: {
        providers: [{ resolve: path.join(__dirname, "providers"), id: "story83", options: {} }],
      },
    },
    { key: "admin_ui", resolve: "@mercurjs/core/modules/admin-ui", options: { disable: true } },
    { key: "vendor_ui", resolve: "@mercurjs/core/modules/vendor-ui", options: { disable: true } },
  ],
})
