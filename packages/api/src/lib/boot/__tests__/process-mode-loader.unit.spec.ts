import { ContainerRegistrationKeys, Modules } from "@medusajs/framework/utils"
import loader, { marketContextCache } from "../../../loaders/market-context-cache"
import { _resetRlsPoolHook, installRlsPoolHook, isRlsPoolHookInstalled } from "../../rls-pool-hook"
import { resolveProcessMode } from "../process-mode-table"

describe("3.3 R2 boot loader uses process argv and worker env", () => {
  const argv = process.argv
  const worker = process.env.MEDUSA_WORKER_MODE
  const testType = process.env.TEST_TYPE
  let prime: jest.SpyInstance
  beforeEach(() => {
    _resetRlsPoolHook(); delete process.env.MEDUSA_WORKER_MODE
    prime = jest.spyOn(marketContextCache, "ensureLoaded").mockResolvedValue(undefined)
  })
  afterEach(() => { process.argv = argv; if (worker === undefined) delete process.env.MEDUSA_WORKER_MODE; else process.env.MEDUSA_WORKER_MODE = worker; prime.mockRestore(); if (testType === undefined) delete process.env.TEST_TYPE; else process.env.TEST_TYPE = testType })
  function setup(command: string) {
    process.argv = ["/usr/bin/node", "/repo/node_modules/@medusajs/cli/cli.js", command]
    const db = { client: { acquireConnection: jest.fn(), releaseConnection: jest.fn() }, raw: jest.fn() }
    const nativeAuthenticate = jest.fn(async () => false)
    const apiKey = { authenticate: nativeAuthenticate }
    const container = { resolve: (key: string) => {
      if (key === ContainerRegistrationKeys.PG_CONNECTION) return db
      if (key === Modules.API_KEY) return apiKey
      return { info: jest.fn() }
    } } as any
    return { db, container, apiKey, nativeAuthenticate }
  }
  it("boot start installs hook", async () => {
    const h = setup("start")
    prime.mockImplementationOnce(async () => {
      expect(h.apiKey.authenticate).not.toBe(h.nativeAuthenticate)
    })
    await loader(h)
    expect(isRlsPoolHookInstalled(h.db)).toBe(true); expect(prime).toHaveBeenCalled()
  })
  it("boot migration skips hook and cache", async () => {
    const h = setup("db:migrate:scripts"); await loader(h)
    expect(isRlsPoolHookInstalled(h.db)).toBe(false); expect(prime).not.toHaveBeenCalled()
  })
  it("KU-79.5 refuses migration with installed hook", async () => {
    const h = setup("db:migrate:scripts"); installRlsPoolHook(h.db)
    await expect(loader(h)).rejects.toThrow("GP_PROCESS_MODE_HOOK_FORBIDDEN")
  })
  it("KU-79.6 refuses unknown command at real boot entry", async () => {
    const h = setup("unknown-command")
    await expect(loader(h)).rejects.toThrow("GP_PROCESS_MODE_REFUSED")
    expect(prime).not.toHaveBeenCalled(); expect(isRlsPoolHookInstalled(h.db)).toBe(false)
  })
  it("start plus worker env resolves worker and installs from boot", async () => {
    const h = setup("start"); process.env.MEDUSA_WORKER_MODE = "worker"
    expect(resolveProcessMode(process.argv, { env: process.env } as any).mode).toBe("worker")
    await loader(h); expect(isRlsPoolHookInstalled(h.db)).toBe(true)
  })
  it("explicit integration runner entry installs hook with Jest argv", async () => {
    const h = setup("start")
    process.argv = [process.execPath, "/repo/node_modules/jest/bin/jest.js"]
    process.env.TEST_TYPE = "integration:http"
    await loader(h); expect(isRlsPoolHookInstalled(h.db)).toBe(true)
  })
  it("worker env cannot turn migration or unknown command into a serving process", async () => {
    const h = setup("unknown-command"); process.env.MEDUSA_WORKER_MODE = "worker"
    await expect(loader(h)).rejects.toThrow("GP_PROCESS_MODE_REFUSED")
  })
})
