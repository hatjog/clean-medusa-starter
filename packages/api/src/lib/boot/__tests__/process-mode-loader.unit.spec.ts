/**
 * Story 3.3 R2 (KU-79.5, KU-79.6) — przepięte w Story 3.7 z martwego default
 * exportu `loaders/market-context-cache.ts` na loader modułu GP
 * `modules/voucher/loaders/install-rls-hook-on-boot.ts` (siedziba ADR-251).
 */
import { ContainerRegistrationKeys } from "@medusajs/framework/utils"
import { resolveProcessMode } from "../process-mode-table"

describe("3.3 R2 boot loader uses process argv and worker env", () => {
  const argv = process.argv
  const worker = process.env.MEDUSA_WORKER_MODE
  const testType = process.env.TEST_TYPE
  let hook: any
  beforeEach(() => { delete process.env.MEDUSA_WORKER_MODE; delete process.env.TEST_TYPE })
  afterEach(() => { process.argv = argv; if (worker === undefined) delete process.env.MEDUSA_WORKER_MODE; else process.env.MEDUSA_WORKER_MODE = worker; if (testType === undefined) delete process.env.TEST_TYPE; else process.env.TEST_TYPE = testType })
  function load(): (a: unknown) => Promise<unknown> {
    let mod: any
    jest.isolateModules(() => {
      hook = require("../../rls-pool-hook")
      mod = require("../../../modules/voucher/loaders/install-rls-hook-on-boot")
    })
    return mod.default
  }
  function setup(command: string) {
    process.argv = ["/usr/bin/node", "/repo/node_modules/@medusajs/cli/cli.js", command]
    const db = { client: { acquireConnection: jest.fn(), releaseConnection: jest.fn() }, raw: jest.fn() }
    const container = { resolve: (key: string) => key === ContainerRegistrationKeys.PG_CONNECTION ? db : undefined }
    return { db, container }
  }
  it("boot migration skips hook", async () => {
    const h = setup("db:migrate:scripts"); await load()(h)
    expect(hook.isRlsPoolHookInstalled(h.db)).toBe(false)
  })
  it("KU-79.5 refuses migration with installed hook", async () => {
    const h = setup("db:migrate:scripts"); const loader = load(); hook.installRlsPoolHook(h.db as never)
    await expect(loader(h)).rejects.toThrow("GP_PROCESS_MODE_HOOK_FORBIDDEN")
  })
  it("KU-79.6 refuses unknown command at real boot entry", async () => {
    const h = setup("unknown-command")
    await expect(load()(h)).rejects.toThrow("GP_PROCESS_MODE_REFUSED")
    expect(hook.isRlsPoolHookInstalled(h.db)).toBe(false)
  })
  it("start plus worker env resolves worker (installing mode)", () => {
    setup("start"); process.env.MEDUSA_WORKER_MODE = "worker"
    expect(resolveProcessMode(process.argv, { env: process.env } as any)).toEqual({ mode: "worker", installsHook: true })
  })
  it("worker env cannot turn migration or unknown command into a serving process", async () => {
    const h = setup("unknown-command"); process.env.MEDUSA_WORKER_MODE = "worker"
    await expect(load()(h)).rejects.toThrow("GP_PROCESS_MODE_REFUSED")
  })
})
