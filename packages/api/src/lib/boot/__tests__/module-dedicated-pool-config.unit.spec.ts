import { dedicatedPoolsInstall, assertCoreModulePools } from "../module-dedicated-pool-config"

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


describe("ADR-276 KU-79.15 — odmowa po rozwiązaniu konfiguracji", () => {
  const env = { GP_WORKFLOW_ENGINE_DATABASE_URL: "postgres://gp_workflow_engine@h/db_test", GP_AUTH_IDENTITY_DATABASE_URL: "postgres://gp_auth_identity@h/db_test" }
  const modules = () => [
    { key: "workflows", resolve: "@medusajs/medusa/workflow-engine-inmemory", options: { database: { clientUrl: env.GP_WORKFLOW_ENGINE_DATABASE_URL, pool: { min: 0, max: 4 }, driverOptions: { connection: { application_name: "gp-workflow-engine" } } } } },
    { key: "auth", resolve: "@medusajs/medusa/auth", options: { database: { clientUrl: env.GP_AUTH_IDENTITY_DATABASE_URL, pool: { min: 0, max: 4 }, driverOptions: { connection: { application_name: "gp-auth-identity" } } } } },
  ]
  it("akceptuje array i rozwiązany record, odmawia Redis, puli wspólnej, dodatkowego modułu i driver override", () => {
    expect(() => assertCoreModulePools({ modules: modules() }, true, env)).not.toThrow()
    expect(() => assertCoreModulePools({ modules: Object.fromEntries(modules().map(({ key, ...m }) => [key, m])) }, true, env)).not.toThrow()
    const extra = [...modules(), { key: "translation", options: { database: { clientUrl: env.GP_AUTH_IDENTITY_DATABASE_URL } } }]
    expect(() => assertCoreModulePools({ modules: extra }, true, env)).toThrow("GP_MODULE_POOL_CONFIG_REFUSED: translation")
    for (const field of ["user", "password", "host", "database", "connectionString"]) {
      const override: any[] = modules(); override[0].options.database.driverOptions.connection[field] = "owner"
      expect(() => assertCoreModulePools({ modules: override }, true, env)).toThrow("GP_MODULE_POOL_CONFIG_REFUSED")
    }
    const redis = modules(); redis[0].resolve = "@medusajs/medusa/workflow-engine-redis"
    expect(() => assertCoreModulePools({ modules: redis }, true, env)).toThrow("GP_MODULE_POOL_ENGINE_REFUSED")
    const shared: any[] = modules(); delete shared[0].options.database
    expect(() => assertCoreModulePools({ modules: shared }, true, env)).toThrow("GP_MODULE_POOL_CONFIG_REFUSED")
  })
})
