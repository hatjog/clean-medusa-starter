/** ADR-276 KU-79.25: dwa przypadki pełnej GP, wyłącznie własny klon pg_profile. */
import { medusaIntegrationTestRunner } from "@medusajs/test-utils"
import { ContainerRegistrationKeys } from "@medusajs/framework/utils"
import { isRlsPoolHookInstalled } from "../../packages/api/src/lib/rls-pool-hook"

jest.setTimeout(180_000)
medusaIntegrationTestRunner({
  inApp: true,
  env: { PORT: "", REDIS_URL: "" },
  testSuite: ({ api, getContainer }) => {
    it.each([1, 2])("przypadek %s zaczyna się z hookiem F4 i odpowiada HTTP", async () => {
      expect(isRlsPoolHookInstalled(getContainer().resolve(ContainerRegistrationKeys.PG_CONNECTION))).toBe(true)
      expect((await api.get("/health")).status).toBe(200)
    })
  },
})
