const { evaluateTestDatabaseUrls } = require("../../../../../../integration-tests/test-db-guard")

describe("ADR-276 KU-79.22 — URL-e osobnych pul w test-db-guard", () => {
  const env = { DATABASE_URL: "postgres://h/a_test", GP_CORE_DATABASE_URL: "postgres://h/core_test", GP_MERCUR_DATABASE_URL: "postgres://h/a_test" }
  it.each(["GP_AUTH_IDENTITY_DATABASE_URL", "GP_WORKFLOW_ENGINE_DATABASE_URL"])("odmawia %s wskazującego dev albo pustego", variable => {
    for (const value of ["postgres://h/a_dev", ""]) {
      const verdict = evaluateTestDatabaseUrls({ ...env, [variable]: value })
      expect(verdict.allowed).toBe(false)
      expect(verdict.refusals[0].variable).toBe(variable)
    }
    expect(evaluateTestDatabaseUrls({ ...env, [variable]: "postgres://h/a_test" }).allowed).toBe(true)
  })
})
