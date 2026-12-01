jest.mock("@mercurjs/core/with-mercur", () => ({ withMercur: (config: any) => config }))
import { assertCoreModulePools } from "../module-dedicated-pool-config"

it("r15: fixture sagi 8.3 używa obu dedykowanych pul ADR-276, także dla waitWorkflowExecutions", () => {
  const saved = process.env
  process.env = { ...saved,
    GP_WORKFLOW_ENGINE_DATABASE_URL: "postgres://gp_workflow_engine@localhost/owned_test",
    GP_AUTH_IDENTITY_DATABASE_URL: "postgres://gp_auth_identity@localhost/owned_test" }
  try {
    jest.isolateModules(() => {
      const config = require("../../../../../../integration-tests/story-8-3-app/medusa-config")
      expect(() => assertCoreModulePools(config, true, process.env)).not.toThrow()
      // Zmiana workflow na wspólną pulę jest odrzucana.
      delete config.modules.find((m: any) => m.key === "workflows").options.database
      expect(() => assertCoreModulePools(config, true, process.env)).toThrow("GP_MODULE_POOL_CONFIG_REFUSED")
    })
  } finally { process.env = saved }
})
