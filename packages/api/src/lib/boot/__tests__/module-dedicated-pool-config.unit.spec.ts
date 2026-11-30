import { dedicatedPoolsInstall } from "../module-dedicated-pool-config"

describe("ADR-276 — osobne pule wyłącznie w trybach instalujących", () => {
  const variables = ["GP_WORKFLOW_ENGINE_DATABASE_URL"]
  const env = { GP_WORKFLOW_ENGINE_DATABASE_URL: "postgres://gp_workflow_engine@h/a_test" }
  const guard = jest.fn(() => ({ allowed: true as const, reason: "verified" }))
  beforeEach(() => guard.mockClear())
  it.each(["start", "develop", "exec", "worker"])("%s wymaga URL i pozytywnego strażnika", mode => {
    expect(dedicatedPoolsInstall(env, ["node", "medusa", mode], variables, guard)).toBe(true)
    expect(guard).toHaveBeenCalledTimes(1)
    expect(() => dedicatedPoolsInstall({}, ["node", "medusa", mode], variables, guard)).toThrow("GP_MODULE_POOL_URL_REQUIRED")
  })
  it.each(["db:migrate", "db:migrate:scripts", "db:sync-links", "user", "seed", "build"])("%s pozostawia konfigurację właściciela", mode => {
    expect(dedicatedPoolsInstall({}, ["node", "medusa", mode], variables, guard)).toBe(false)
    expect(guard).not.toHaveBeenCalled()
  })
  it("TEST_TYPE nie obchodzi jawnego start ani trybu migracyjnego", () => {
    expect(() => dedicatedPoolsInstall({ TEST_TYPE: "unit" }, ["node", "medusa", "start"], variables, guard)).toThrow("GP_MODULE_POOL_URL_REQUIRED")
    expect(dedicatedPoolsInstall({ TEST_TYPE: "integration:modules" }, ["node", "medusa", "db:migrate"], variables, guard)).toBe(false)
  })
  it("runner także wymaga strażnika, nie fallbacku DATABASE_URL", () => {
    expect(() => dedicatedPoolsInstall({ TEST_TYPE: "integration:modules", DATABASE_URL: "postgres://owner@h/db" }, ["jest"], variables, guard)).toThrow("GP_MODULE_POOL_URL_REQUIRED")
    expect(dedicatedPoolsInstall({ ...env, TEST_TYPE: "integration:modules" }, ["jest"], variables, guard)).toBe(true)
  })
  it("odmawia niesprawdzonej macierzy i nieznanego trybu", () => {
    expect(() => dedicatedPoolsInstall(env, ["node", "medusa", "start"], variables,
      () => ({ allowed: false, code: "GP_MODULE_POOL_ROLE_REFUSED", detail: "matrix" }))).toThrow("GP_MODULE_POOL_ROLE_REFUSED")
    expect(() => dedicatedPoolsInstall(env, ["node", "medusa", "unknown"], variables, guard)).toThrow("GP_PROCESS_MODE_REFUSED")
  })
})
