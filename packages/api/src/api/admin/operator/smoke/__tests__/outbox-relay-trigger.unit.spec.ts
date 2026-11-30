const mockRelay = jest.fn()
jest.mock("../../../../../jobs/domain-event-outbox-relay", () => ({
  runDomainEventOutboxRelay: (...args: unknown[]) => mockRelay(...args),
}))

import { DomainEventOutboxError } from "../../../../../modules/voucher/domain-event-outbox"
import { execFileSync } from "node:child_process"
import { resolve } from "node:path"

const savedEnv = { ...process.env }
beforeEach(() => {
  process.env = { ...savedEnv, GP_SMOKE_JOB_TRIGGERS: "1", GP_INSTANCE_ID: "gp-test" }
})
afterEach(() => {
  process.env = { ...savedEnv }
  mockRelay.mockReset()
})

async function trigger(actor: string | undefined = "operator_42", loggerFails = false) {
  const { POST } = require("../jobs/domain-event-outbox-relay/tick/route")
  const audit: string[] = []
  const req = {
    method: "POST", path: "/admin/operator/smoke/jobs/domain-event-outbox-relay/tick",
    operatorAuth: actor ? { actor_id: actor } : undefined,
    scope: { resolve: () => ({ info: (line: string) => {
      if (loggerFails) throw new Error("sink down")
      audit.push(line)
    } }) },
  }
  const res = { status: jest.fn(), json: jest.fn() }
  res.status.mockReturnValue(res)
  await POST(req, res)
  return { req, res, audit }
}

describe("Story 4.2 R4 — tick rzeczywistego przekaźnika outboxu", () => {
  it("r12: rzeczywisty RoutesLoader pomija wyłączone pliki i ładuje dokładnie trzy smoke trasy", () => {
    const script = `
      const path = require("node:path")
      const { RoutesLoader } = require(path.join(path.dirname(require.resolve("@medusajs/framework/http")), "routes-loader.js"))
      ;(async () => {
        const loader = new RoutesLoader()
        await loader.scanDir(process.env.GP_R12_ROUTES_DIR)
        process.stdout.write(JSON.stringify(loader.getRoutes().map(r => r.method + " " + r.matcher).sort()))
        process.exit(0)
      })().catch(() => process.exit(1))
    `
    const load = (flag: string) => JSON.parse(execFileSync(process.execPath, ["-r", "ts-node/register/transpile-only", "-e", script], {
      cwd: resolve(__dirname, "../../../../../../../.."),
      env: { ...process.env, GP_R12_ROUTES_DIR: resolve(__dirname, ".."), GP_SMOKE_JOB_TRIGGERS: flag, GP_INSTANCE_ID: "gp-test" },
      encoding: "utf8", timeout: 60000,
    }))
    expect(load("0")).toEqual([])
    expect(load("1")).toEqual([
      "POST /events/booking-appointment-confirmed", "POST /jobs/domain-event-outbox-relay/tick", "POST /jobs/entitlement-expiry-sweeper/tick",
    ])
  }, 120000)
  it.each([
    "../jobs/domain-event-outbox-relay/tick/route",
    "../jobs/entitlement-expiry-sweeper/tick/route",
    "../events/booking-appointment-confirmed/route",
  ])("r12: natywna konfiguracja ładowania %s używa ścisłej flagi i instancji testowej", route => {
    const { isFileDisabled } = jest.requireActual("@medusajs/framework/utils")
    require(route)
    const file = require.resolve(route)
    expect(isFileDisabled(file)).toBe(false)
    process.env.GP_SMOKE_JOB_TRIGGERS = "true"
    expect(isFileDisabled(file)).toBe(true)
    delete process.env.GP_SMOKE_JOB_TRIGGERS
    expect(isFileDisabled(file)).toBe(true)
    process.env.GP_SMOKE_JOB_TRIGGERS = "1"
    process.env.GP_INSTANCE_ID = "gp-prod"
    process.env.DATABASE_URL = "postgres://u@h/gp_prod"
    expect(isFileDisabled(file)).toBe(true)
    process.env.DATABASE_URL = "postgres://u@h/gp_story_33_test"
    expect(isFileDisabled(file)).toBe(false)
  })
  it("wywołuje wejście joba z kontenerem żądania, zwraca wyniki i audyt", async () => {
    const results = [{ market_id: "bonbeauty", delivered: ["outbox_42"], retried: [], dead_lettered: [], deferred: [], skipped_locked: false }]
    mockRelay.mockImplementation(async () => results)
    const { req, res, audit } = await trigger()
    expect(mockRelay).toHaveBeenCalledTimes(1)
    expect(mockRelay).toHaveBeenCalledWith(req.scope)
    expect(res.status).toHaveBeenCalledWith(200)
    expect(res.json).toHaveBeenCalledWith({ job: "domain-event-outbox-relay", results })
    expect(audit).toHaveLength(2)
    expect(audit[0]).toContain('"outcome":"started"')
    expect(audit[1]).toContain('"outcome":"ok"')
  })

  it.each(["flag_missing", "not_test_instance"])("%s: 404 przed jobem", async (reason) => {
    if (reason === "flag_missing") delete process.env.GP_SMOKE_JOB_TRIGGERS
    else {
      process.env.GP_INSTANCE_ID = "gp-prod"
      process.env.DATABASE_URL = "postgres://u@h/gp_mercur"
    }
    const { res } = await trigger()
    expect(res.status).toHaveBeenCalledWith(404)
    expect(mockRelay).not.toHaveBeenCalled()
  })

  it("brak operatora: 401 przed jobem", async () => {
    const { res } = await trigger("")
    expect(res.status).toHaveBeenCalledWith(401)
    expect(mockRelay).not.toHaveBeenCalled()
  })

  it("porażka audytu: 500 przed jobem", async () => {
    const { res } = await trigger("operator_42", true)
    expect(res.status).toHaveBeenCalledWith(500)
    expect(mockRelay).not.toHaveBeenCalled()
  })

  it("GP_OUTBOX_RELAY_FAILED: 500 z nazwanym kodem, bez szczegółów błędu", async () => {
    mockRelay.mockRejectedValue(new DomainEventOutboxError("GP_OUTBOX_RELAY_FAILED", "secret detail"))
    const { res, audit } = await trigger()
    expect(res.status).toHaveBeenCalledWith(500)
    expect(res.json).toHaveBeenCalledWith({ type: "smoke_trigger_failed", error_code: "GP_OUTBOX_RELAY_FAILED" })
    expect(JSON.stringify(res.json.mock.calls)).not.toContain("secret detail")
    expect(audit[1]).toContain('"outcome":"error"')
  })

  it("nieznana porażka: 500 bez treści wyjątku", async () => {
    mockRelay.mockRejectedValue(new Error("secret detail"))
    const { res } = await trigger()
    expect(res.status).toHaveBeenCalledWith(500)
    expect(JSON.stringify(res.json.mock.calls)).not.toContain("secret detail")
  })
})
