/** ADR-276 KU-79.25: dwa przypadki pełnej GP, wyłącznie własny klon pg_profile. */
import { medusaIntegrationTestRunner } from "@medusajs/test-utils"
import { ContainerRegistrationKeys, Modules } from "@medusajs/framework/utils"
import { isRlsPoolHookInstalled } from "../../packages/api/src/lib/rls-pool-hook"

jest.setTimeout(180_000)
medusaIntegrationTestRunner({
  inApp: true,
  env: { PORT: "" },
  testSuite: ({ api, getContainer, dbConnection }) => {
    it.each([1, 2])("przypadek %s zaczyna się z hookiem F4 i odpowiada HTTP", async () => {
      expect(isRlsPoolHookInstalled(getContainer().resolve(ContainerRegistrationKeys.PG_CONNECTION))).toBe(true)
      expect((await api.get("/health")).status).toBe(200)
      // Mutant teardownu: audyt nadal odmawia TRUNCATE także po drugim bootcie.
      await expect(dbConnection.raw('TRUNCATE public.operator_multi_vendor_flag_audit')).rejects.toThrow("operator_mv_flag_audit_immutable_violation")
      // Kontrola ujemna bez rynku; pula współdzielona nie dostaje wyjątku fixture.
      await expect(getContainer().resolve<any>(ContainerRegistrationKeys.PG_CONNECTION).raw("SELECT 1")).rejects.toThrow("missing_market_context")
      // Odczyt techniczny workflow_execution ma osobną rolę ADR-276, bez hook bypass.
      await expect(getContainer().resolve<any>(Modules.WORKFLOW_ENGINE).listWorkflowExecutions({})).resolves.toEqual(expect.any(Array))
    })
  },
})
