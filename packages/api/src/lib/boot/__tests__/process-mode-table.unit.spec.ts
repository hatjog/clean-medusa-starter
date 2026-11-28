import {
  INSTALLING_MODES,
  NON_INSTALLING_MODES,
  PROCESS_MODE_HOOK_FORBIDDEN,
  PROCESS_MODE_REFUSED,
  assertHookInstallAllowed,
  detectProcessMode,
  resolveProcessMode,
} from "../process-mode-table"

const node = "/usr/bin/node"
const medusa = "/repo/node_modules/@medusajs/cli/cli.js"
const mercur = "/repo/node_modules/.bin/mercur"

describe("process mode table (ADR-253 pkt 4)", () => {
  it("is closed: exactly the installing and non-installing modes of ADR-253", () => {
    expect([...INSTALLING_MODES]).toEqual(["start", "develop", "exec", "medusaIntegrationTestRunner", "worker"])
    expect([...NON_INSTALLING_MODES]).toEqual(["db:migrate", "db:migrate:scripts", "db:sync-links", "user", "seed"])
  })

  it.each(["start", "develop", "exec", "worker"])("mode %s installs the hook", (m) => {
    expect(resolveProcessMode([node, medusa, m])).toEqual({ mode: m, installsHook: true })
  })

  it.each([...NON_INSTALLING_MODES])("mode %s does not install the hook", (m) => {
    expect(resolveProcessMode([node, medusa, m])).toEqual({ mode: m, installsHook: false })
  })

  it("detects the mode explicitly from argv, not from the absence of ApiLoader", () => {
    expect(detectProcessMode([node, medusa, "db:migrate:scripts", "--foo"])).toBe("db:migrate:scripts")
    expect(detectProcessMode([node, "/some/app.js"])).toBeNull()
  })

  it("integration test runner is declared, not guessed", () => {
    expect(resolveProcessMode([node, "/jest.js"], { integrationTestRunner: true })).toEqual({
      mode: "medusaIntegrationTestRunner",
      installsHook: true,
    })
  })

  it("Mercur CLI serving HTTP inherits start/develop", () => {
    expect(resolveProcessMode([node, mercur, "develop"]).mode).toBe("develop")
    expect(resolveProcessMode([node, mercur, "start"]).installsHook).toBe(true)
  })

  it("KU-79.6: a mode outside the table is a refusal to start with a code", () => {
    expect(() => resolveProcessMode([node, medusa, "plugin:build"])).toThrow(PROCESS_MODE_REFUSED)
    expect(() => resolveProcessMode([node, "/app.js"])).toThrow(PROCESS_MODE_REFUSED)
  })

  it("KU-79.5: db:migrate:scripts with the hook installed fails", () => {
    expect(() => assertHookInstallAllowed("db:migrate:scripts", true)).toThrow(PROCESS_MODE_HOOK_FORBIDDEN)
    expect(() => assertHookInstallAllowed("db:migrate:scripts", false)).not.toThrow()
    expect(() => assertHookInstallAllowed("start", true)).not.toThrow()
  })
})
