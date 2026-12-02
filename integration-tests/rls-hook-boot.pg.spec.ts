/** Story 3.7 AC1/KU-53.7: rzeczywisty default loader Medusy, nowy proces per tryb. */
import { runBootProbe, saveBootReports } from "./rls-hook-boot/run-probe"

jest.setTimeout(150_000)
afterAll(saveBootReports)

describe("AC1 — rzeczywisty boot Medusy na PG", () => {
  it.each(["start", "develop", "exec", "worker", "medusaIntegrationTestRunner"])("%s instaluje przed HTTP/jobami i izoluje bonbeauty/testmarketb", mode => {
    const report = runBootProbe(mode)
    expect(report.verdict).toBe("PASS")
    expect(report.loader_completed).toBe(true)
    expect(report.voucher_module_loaded).toBe(true)
    expect(report.installed).toBe(true)
    expect(report.before_http).toBe(true)
    expect(report.checkpoint).toBe("medusa-loader:before-http-guard-and-jobs")
    expect(report.pg).toEqual({ current_user: "medusa_store", market_id: "bonbeauty" })
    expect(report.contextless_acquire_denied).toBe(true)
    expect(report.isolation.bonbeauty).toEqual([{ id: "own-a", market_id: "bonbeauty" }])
    expect(report.isolation.testmarketb).toEqual([{ id: "foreign-b", market_id: "testmarketb" }])
    expect(report.isolation.foreign_in_bonbeauty).toEqual([])
    expect(report.isolation.without_rls).toHaveLength(2)
  })
  it.each(["db:migrate", "db:migrate:scripts", "db:sync-links", "user", "seed"])("%s nie instaluje hooka", mode => {
    const report = runBootProbe(mode)
    expect(report.verdict).toBe("PASS")
    expect(report.loader_completed).toBe(true)
    expect(report.installed).toBe(false)
    expect(report.before_http).toBe(false)
  })
  it.each(["registration-return", "ensure-unreachable", "f4-unreachable", "loaders-sliced", "voucher-disabled"])("KU-53.7: mutant %s nie daje PASS", mutant => {
    const report = runBootProbe("start", ["--mutant", mutant])
    expect(report.verdict).toBe("FAIL")
    expect(report.loader_completed).toBe(false)
    expect(report.before_http).toBe(false)
    expect(report.error_code).toMatch(/^GP_/)
  })
})
