jest.mock("../register-core-boot-phases", () => ({ registerCoreBootPhases: jest.fn() }))
jest.mock("../../../loaders/market-context-cache", () => ({ marketContextCache: { ensureLoaded: jest.fn() } }))
import { assertRunnerDatabase, beginRunnerSession, registerRunnerPhases, runnerModulePools, resetRunnerInstances, destroyRunnerPools } from "../../../../../../integration-tests/gp-core-runner"
import { registerCoreBootPhases } from "../register-core-boot-phases"
import { marketContextCache } from "../../../loaders/market-context-cache"

describe("ADR-276 R2(f) — strażnik pomocnika runnera", () => {
  const env = process.env
  beforeEach(() => { process.env = { ...env, DATABASE_URL: "postgres://owner@localhost/gp_runner_test",
    GP_CORE_DATABASE_URL: "postgres://owner@localhost/gp_core_test", GP_MERCUR_DATABASE_URL: "postgres://owner@localhost/gp_runner_test" }
    delete process.env.GP_AUTH_IDENTITY_DATABASE_URL; delete process.env.GP_WORKFLOW_ENGINE_DATABASE_URL
    jest.clearAllMocks()
  })
  afterEach(() => { process.env = env })
  it("baza runnera musi mieć końcówkę _test przed DDL i fixture", () => {
    expect(() => assertRunnerDatabase("postgres://owner@localhost/gp_runner_test")).not.toThrow()
    expect(() => assertRunnerDatabase("postgres://owner@localhost/gp_live")).toThrow("TEST_DB_URL_NOT_TEST")
  })
  it("dedykowana pula nie może celować w inną bazę ani host runnera", () => {
    process.env.GP_AUTH_IDENTITY_DATABASE_URL = "postgres://gp_auth_identity@localhost/other_test"
    expect(() => assertRunnerDatabase(process.env.DATABASE_URL!)).toThrow("GP_TEST_RUNNER_POOL_TARGET_REFUSED")
    process.env.GP_AUTH_IDENTITY_DATABASE_URL = "postgres://gp_auth_identity@elsewhere/gp_runner_test"
    expect(() => assertRunnerDatabase(process.env.DATABASE_URL!)).toThrow("GP_TEST_RUNNER_POOL_TARGET_REFUSED")
    process.env.GP_AUTH_IDENTITY_DATABASE_URL = "postgres://gp_auth_identity@localhost/gp_runner_test"
    expect(() => assertRunnerDatabase(process.env.DATABASE_URL!)).not.toThrow()
  })
  it("zachowuje referencje pul modułów, deduplikuje współdzielone i odmawia obcej bazy", () => {
    const pool = { client: { config: { connection: { connectionString: process.env.DATABASE_URL } } } }
    const service = { __container__: { manager: { getConnection: () => ({ getKnex: () => pool }) } } }
    expect(runnerModulePools({ modules: { a: service, b: service, c: {} } })).toEqual([pool])
    pool.client.config.connection.connectionString = "postgres://owner@localhost/foreign_test"
    expect(() => runnerModulePools({ modules: { a: service } })).toThrow("GP_TEST_RUNNER_MODULE_POOL_TARGET_REFUSED")
  })
  it("reset instancji zachowuje definicje linków z importów cache Node", async () => {
    const link = { name: "product-seller" }
    const links = [link]
    const sdk = { MedusaModule: { getCustomLinks: () => links, setCustomLink: (value: any) => links.push(value) } }
    await resetRunnerInstances(async () => { links.length = 0 }, sdk)
    expect(links).toEqual([link])
  })
  it("po odmowie zamknięcia jednej puli próbuje pozostałych i deduplikuje wspólną", async () => {
    const first = { destroy: jest.fn(async () => { throw new Error("close failed") }) }
    const last = { destroy: jest.fn(async () => {}) }
    await expect(destroyRunnerPools([first, last, last])).rejects.toThrow("GP_TEST_RUNNER_RESOURCE_CLEANUP_FAILED")
    expect(first.destroy).toHaveBeenCalledTimes(1)
    expect(last.destroy).toHaveBeenCalledTimes(1)
  })
  it("pełna aplikacja inicjalizuje cache i jawnie deklaruje wejście runnera", async () => {
    registerRunnerPhases({ modules: { voucher: {} } })
    expect(registerCoreBootPhases).toHaveBeenCalledWith(expect.any(Function), { integrationTestRunner: true })
    await (registerCoreBootPhases as jest.Mock).mock.calls[0][0]("container")
    expect(marketContextCache.ensureLoaded).toHaveBeenCalledWith("container")
  })
  it("fixture bez voucher pomija tylko cache; nadal rejestruje te same fazy uzbrojenia", async () => {
    registerRunnerPhases({ modules: { payment: {} } })
    expect(registerCoreBootPhases).toHaveBeenCalledWith(expect.any(Function), { integrationTestRunner: true })
    await (registerCoreBootPhases as jest.Mock).mock.calls[0][0]("container")
    expect(marketContextCache.ensureLoaded).not.toHaveBeenCalled()
  })
})

describe("ADR-276 runner — własny klon profilu przed odczytem konfiguracji", () => {
  const env = process.env
  const target = { clientUrl: "postgres://owner@localhost/gp_story_runner_1_test", dbName: "gp_story_runner_1_test" }
  beforeEach(() => {
    process.env = { ...env, DATABASE_URL: "postgres://owner@localhost/gp_mercur_pg_test",
      GP_MERCUR_DATABASE_URL: "postgres://owner@localhost/gp_mercur_pg_test",
      GP_CORE_DATABASE_URL: "postgres://owner@localhost/gp_core_pg_test",
      GP_TEST_RUNNER_TEMPLATE_DATABASE: "gp_mercur_pg_test",
      GP_WORKFLOW_ENGINE_DATABASE_PASSWORD: "unit-only-workflow", GP_AUTH_IDENTITY_DATABASE_PASSWORD: "unit-only-auth" }
    delete process.env.GP_INSTANCE_ID
  })
  afterEach(() => { process.env = env })
  function database(options: { existing?: boolean; role?: string; coreId?: string; owner?: string; createError?: boolean; guardError?: boolean } = {}) {
    const commands: string[] = []
    const Client = class {
      url: URL
      constructor(config: any) { this.url = new URL(config.connectionString) }
      async connect() {}
      async end() {}
      async query(sql: string) {
        commands.push(sql)
        if (sql.includes("FROM gp_meta.stack_marker")) return { rows: [{ instance_id: this.url.pathname.includes("gp_core") ? options.coreId ?? "profile-id" : "profile-id",
          stack_role: options.role ?? "pg_profile", database: this.url.pathname.slice(1), database_owner: options.owner ?? "owner", login_role: "owner" }] }
        if (sql.startsWith("SELECT 1 FROM pg_database")) return { rows: options.existing ? [{}] : [] }
        if (sql.startsWith("CREATE DATABASE") && options.createError) throw new Error("external failure must be redacted")
        return { rows: [] }
      }
    }
    const guard = jest.fn(() => options.guardError ? { allowed: false, code: "GP_MODULE_POOL_ROLE_REFUSED", detail: "matrix" } : { allowed: true, reason: "matrix verified" })
    return { commands, deps: { Client, guard } as any, guard }
  }
  it("przed configLoaderOverride wiąże dedykowane pule z wygenerowaną bazą i odtwarza env po sesji", async () => {
    const h = database(); const previous = process.env.DATABASE_URL
    const session = await beginRunnerSession(target, { PORT: "" }, h.deps)
    expect(session.ownedDatabase).toBe(target.dbName)
    expect(process.env.DATABASE_URL).toBe(target.clientUrl)
    expect(process.env.GP_MERCUR_DATABASE_URL).toBe(target.clientUrl)
    expect(process.env.GP_INSTANCE_ID).toBe("profile-id")
    for (const variable of ["GP_WORKFLOW_ENGINE_DATABASE_URL", "GP_AUTH_IDENTITY_DATABASE_URL"]) {
      const url = new URL(process.env[variable]!)
      expect(url.pathname).toBe("/" + target.dbName)
      expect(url.username).not.toBe("owner")
    }
    expect(h.guard).toHaveBeenCalled()
    expect(h.commands.filter(c => c.startsWith("CREATE DATABASE"))).toHaveLength(2)
    expect(h.commands).toContain('CREATE DATABASE "gp_story_runner_1_test" TEMPLATE "gp_mercur_pg_test"')
    expect(new URL(process.env.GP_CORE_DATABASE_URL!).pathname).toMatch(/^\/gp_story_core_[a-f0-9]+_test$/)
    expect(h.commands.some(c => c.includes("ALTER ROLE"))).toBe(false)
    await session.cleanup()
    expect(h.commands.filter(c => c.startsWith("DROP DATABASE"))).toHaveLength(2)
    expect(process.env.DATABASE_URL).toBe(previous)
    expect(process.env.GP_INSTANCE_ID).toBeUndefined()
  })
  it.each([{ role: "live" }, { coreId: "other-instance" }, { owner: "other-owner" }])("odmawia niezgodnego markera/własności %j przed clone", async options => {
    const h = database(options)
    await expect(beginRunnerSession(target, {}, h.deps)).rejects.toThrow("GP_TEST_RUNNER_TEMPLATE_MARKER_REFUSED")
    expect(h.commands.some(c => /^(CREATE|DROP) DATABASE/.test(c))).toBe(false)
    expect(process.env.GP_INSTANCE_ID).toBeUndefined()
  })
  it("jawna obca instancja odmawia przed DDL", async () => {
    process.env.GP_INSTANCE_ID = "foreign"
    const h = database()
    await expect(beginRunnerSession(target, {}, h.deps)).rejects.toThrow("GP_TEST_RUNNER_TEMPLATE_MARKER_REFUSED")
    expect(h.commands.some(c => /^(CREATE|DROP) DATABASE/.test(c))).toBe(false)
  })
  it("istniejąca baza o dbName nie jest przejmowana ani kasowana", async () => {
    const h = database({ existing: true })
    await expect(beginRunnerSession(target, {}, h.deps)).rejects.toThrow("GP_TEST_RUNNER_DATABASE_ALREADY_EXISTS")
    expect(h.commands.some(c => /^(CREATE|DROP) DATABASE/.test(c))).toBe(false)
  })
  it("odmowa audytu roli kasuje wyłącznie własną utworzoną clone i przywraca env", async () => {
    const h = database({ guardError: true }); const previous = process.env.DATABASE_URL
    await expect(beginRunnerSession(target, {}, h.deps)).rejects.toThrow("GP_TEST_RUNNER_CLONE_POOL_MATRIX_REFUSED")
    expect(h.commands.filter(c => c.startsWith("DROP DATABASE"))).toHaveLength(2)
    expect(h.commands).toContain('DROP DATABASE "gp_story_runner_1_test"')
    expect(process.env.DATABASE_URL).toBe(previous)
    expect(process.env.GP_INSTANCE_ID).toBeUndefined()
  })
  it("zajęty template daje odmowę bez FORCE, kasowania bazy i kończenia cudzych sesji", async () => {
    const h = database({ createError: true })
    await expect(beginRunnerSession(target, {}, h.deps)).rejects.toThrow("GP_TEST_RUNNER_SESSION_REFUSED")
    expect(h.commands.some(c => /DROP DATABASE|FORCE|terminate_backend/.test(c))).toBe(false)
  })
  it("launcher konfiguruje profil PG i DB_* bez zmiany środowiska operatora", () => {
    const { runnerEnv } = require("../../../../../../integration-tests/manual/story-3-3-r9-runner.cjs")
    const input = { GP_MERCUR_DATABASE_URL: "postgres://owner@localhost:55432/gp_mercur_test", GP_CORE_DATABASE_URL: "postgres://owner@localhost:55432/gp_core_test",
      GP_INSTANCE_ID: "gp-test", GP_WORKFLOW_ENGINE_DATABASE_PASSWORD: "unit-workflow", GP_AUTH_IDENTITY_DATABASE_PASSWORD: "unit-auth" }
    const configured = runnerEnv(input)
    expect(new URL(configured.DATABASE_URL).pathname).toBe("/gp_mercur_pg_test")
    expect(new URL(configured.GP_CORE_DATABASE_URL).pathname).toBe("/gp_core_pg_test")
    expect(configured.GP_INSTANCE_ID).toBe("gp-test")
    expect(configured.DB_USERNAME).toBe("owner")
    expect(configured.DB_PORT).toBe("55432")
    expect(input.GP_INSTANCE_ID).toBe("gp-test")
    expect(new URL(input.GP_MERCUR_DATABASE_URL).pathname).toBe("/gp_mercur_test")
  })
})


describe("3.3-live L1/L2 — środowisko launchera", () => {
  it("loadEnv z gp-dev nie ustala tożsamości runnera bez jawnej instancji", () => {
    const fs = require("node:fs"), os = require("node:os"), path = require("node:path")
    const { execFileSync } = require("node:child_process")
    const root = path.resolve(__dirname, "../../../../../..")
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "gp33-env-"))
    try {
      fs.writeFileSync(path.join(dir, ".env"), "GP_INSTANCE_ID=gp-dev\n")
      const env: NodeJS.ProcessEnv = { ...process.env, TEST_TYPE: "integration:http", GP_TEST_RUNNER_TEMPLATE_DATABASE: "gp_mercur_pg_test" }
      delete env.GP_INSTANCE_ID
      const script = `require(${JSON.stringify(path.join(root, "jest.config.js"))});process.stdout.write(process.env.GP_INSTANCE_ID || "marker")`
      expect(execFileSync(process.execPath, ["-e", script], { cwd: dir, env, encoding: "utf8" })).toBe("marker")
      env.GP_INSTANCE_ID = "foreign"
      expect(execFileSync(process.execPath, ["-e", script], { cwd: dir, env, encoding: "utf8" })).toBe("foreign")
    } finally { fs.rmSync(dir, { recursive: true, force: true }) }
  })
  it("lokalne URL-e używają localhost dla konfiguratora migracji test-utils, Redis przechodzi bez zmian", () => {
    const { runnerEnv } = require("../../../../../../integration-tests/manual/story-3-3-r9-runner.cjs")
    const result = runnerEnv({ GP_MERCUR_DATABASE_URL: "postgres://owner@127.0.0.1:55432/gp_mercur_test",
      GP_CORE_DATABASE_URL: "postgres://owner@127.0.0.1:55432/gp_core_test", REDIS_URL: "redis://localhost:56379",
      GP_WORKFLOW_ENGINE_DATABASE_PASSWORD: "unit-workflow", GP_AUTH_IDENTITY_DATABASE_PASSWORD: "unit-auth" })
    expect(new URL(result.DATABASE_URL).hostname).toBe("localhost")
    expect(new URL(result.GP_CORE_DATABASE_URL).hostname).toBe("localhost")
    expect(result.REDIS_URL).toBe("redis://localhost:56379")
    expect(result.GP_INSTANCE_ID).toBeUndefined()
  })
})
