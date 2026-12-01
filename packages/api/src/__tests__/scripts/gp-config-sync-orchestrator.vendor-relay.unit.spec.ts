/** R3 R-17: raport prawdziwej pętli orkiestratora, pierwszy przebieg zmienia własność. */
import fs from "node:fs/promises"
import { ContainerRegistrationKeys } from "@medusajs/framework/utils"
import orchestrate from "../../scripts/gp-config-sync-orchestrator"
import vendors from "../../scripts/gp-config-sync-vendors"

jest.mock("../../lib/medusa-exec-market-context", () => ({ withMedusaExecMarketContext: (_name: string, fn: unknown) => fn }))
jest.mock("../../scripts/gp-config-sync-vendors", () => ({ __esModule: true, default: jest.fn() }))
jest.mock("../../scripts/gp-config-sync-catalog", () => ({ __esModule: true, default: jest.fn() }))
jest.mock("../../scripts/gp-config-sync-market-runtime", () => ({ __esModule: true, default: jest.fn().mockResolvedValue({ ok: true }) }))
jest.mock("../../scripts/gp-config-sync-accounts", () => ({ __esModule: true, default: jest.fn().mockResolvedValue({ skipped: true }) }))
jest.mock("../../scripts/gp-config-sync-blog", () => ({ __esModule: true, default: jest.fn().mockResolvedValue({ skipped: true }) }))
jest.mock("../../scripts/gp-config-sync-i18n-content", () => ({ __esModule: true, default: jest.fn().mockResolvedValue({ skipped: true }) }))
jest.mock("../../scripts/gp-config-sync-translations", () => ({ __esModule: true, default: jest.fn().mockResolvedValue({ skipped: true }) }))
jest.mock("../../scripts/gp-config-sync-media", () => ({ __esModule: true, default: jest.fn().mockResolvedValue({ skipped: true }) }))
jest.mock("../../scripts/gp-config-sync-payments", () => ({ __esModule: true, default: jest.fn().mockResolvedValue({ skipped: true }) }))
jest.mock("../../scripts/gp-config-sync-reviews", () => ({ __esModule: true, default: jest.fn().mockResolvedValue({ skipped: true }) }))
jest.mock("../../scripts/gp-config-sync-shipping", () => ({ __esModule: true, default: jest.fn().mockResolvedValue({ skipped: true }) }))

describe("R3 — bootstrap vendors zachowuje audyt ADR-165 w raporcie", () => {
  const originalEnv = process.env
  beforeEach(() => {
    process.env = { ...originalEnv, GP_CONFIG_ROOT: "/tmp/unit-config", GP_FORCE_VENDOR_OVERWRITE: "false" }
    delete process.env.SLACK_WEBHOOK_URL
    delete process.env.GP_STOREFRONT_URL
    delete process.env.STOREFRONT_URL
    jest.spyOn(console, "log").mockImplementation(() => undefined)
    jest.spyOn(console, "warn").mockImplementation(() => undefined)
    jest.spyOn(fs, "readFile").mockRejectedValue(Object.assign(new Error("missing fixture"), { code: "ENOENT" }))
    jest.spyOn(fs, "mkdir").mockResolvedValue(undefined)
    jest.spyOn(fs, "writeFile").mockResolvedValue(undefined)
  })
  afterEach(() => { process.env = originalEnv; process.exitCode = undefined; jest.restoreAllMocks(); jest.clearAllMocks() })

  it.each([true, false])("force=%s: sygnał pierwszego przebiegu jest w raporcie, także gdy drugi już go nie zwraca", async (force) => {
    const signal = { vendor_id: "salon-a", fields: ["description"] }
    let alreadyHandled = false
    ;(vendors as jest.Mock).mockImplementation(async () => {
      const first = !alreadyHandled
      alreadyHandled = true
      return {
        ownership_protected: !force && first ? [signal] : [],
        vendor_overwritten: force && first ? [signal] : [],
        address_write_failures: [], sellers_without_address: [], vendor_status_rejections: [],
      }
    })
    const connection = { query: jest.fn().mockResolvedValue({ rows: [{ locked: true }] }) }
    const db = { raw: jest.fn().mockResolvedValue({ rows: [{ count: 0 }] }), client: {
      acquireConnection: jest.fn().mockResolvedValue(connection), releaseConnection: jest.fn(),
    } }
    const container = { resolve: (key: string) => key === ContainerRegistrationKeys.PG_CONNECTION ? db : { listProducts: async () => [] } }
    await orchestrate({ container, args: ["gp-test", "bonbeauty", ...(force ? ["--force-vendor-overwrite"] : ["--overwrite"])] } as any)
    expect(vendors).toHaveBeenCalledTimes(2)
    const written = (fs.writeFile as jest.Mock).mock.calls.find((c) => String(c[0]).endsWith(".json"))
    expect(written).toBeDefined()
    const report = JSON.parse(String(written![1]))
    expect(report[force ? "vendor_overwritten" : "ownership_protected"]).toEqual([signal])
    expect(report.warnings.join("\n")).toContain("sync-vendors: ADR-165")
    if (!force) expect(report.ok).toBe(false)
    expect(db.client.releaseConnection).toHaveBeenCalledWith(connection)
  })
})
