/**
 * v1.17.0 Story 4.1 fix (DW-15-480, ADR-273): smoke trigger surface of the
 * harness member `job-tick-sweeper-nonempty` (KU-81.2).
 */
const mockSweep = jest.fn()
jest.mock("../../../../../jobs/entitlement-expiry-sweeper", () => {
  const actual = jest.requireActual("../../../../../jobs/entitlement-expiry-sweeper")
  return { ...actual, __esModule: true, default: (...a: unknown[]) => mockSweep(...a) }
})

import { Modules } from "@medusajs/framework/utils"

import * as sweeperJob from "../../../../../jobs/entitlement-expiry-sweeper"
import { config as autoRedeemConfig } from "../../../../../subscribers/entitlement-auto-redeem"
import { OPERATOR_ENTRY_MATCHERS } from "../../../../middlewares/operator"
import {
  BOOKING_CONFIRMED_EVENT,
  evaluateSmokeTriggerGate,
  runSmokeTrigger,
} from "../../../../../lib/smoke-job-triggers"
import { POST as tickPOST } from "../jobs/entitlement-expiry-sweeper/tick/route"
import { POST as eventPOST } from "../events/booking-appointment-confirmed/route"

const ON = { GP_SMOKE_JOB_TRIGGERS: "1", GP_INSTANCE_ID: "gp-test" }

function makeRes() {
  const res: { statusCode?: number; body?: unknown; headersSent: boolean; status: jest.Mock; json: jest.Mock } = {
    headersSent: false,
    status: jest.fn(),
    json: jest.fn(),
  }
  res.status.mockImplementation((c: number) => {
    res.statusCode = c
    return res
  })
  res.json.mockImplementation((b: unknown) => {
    res.body = b
    res.headersSent = true
    return res
  })
  return res
}

function makeReq(body: unknown = {}, extra: Record<string, unknown> = {}) {
  const logs: string[] = []
  const emitted: unknown[] = []
  const req = {
    method: "POST",
    path: "/admin/operator/smoke/x",
    body,
    operatorAuth: { actor_id: "user_op_1" },
    scope: {
      resolve: (k: string) => {
        if (k === "logger") return { info: (m: string) => logs.push(m) }
        if (k === Modules.EVENT_BUS) return { emit: async (msg: unknown) => void emitted.push(msg) }
        throw new Error(`unresolvable ${k}`)
      },
    },
    ...extra,
  }
  return { req, logs, emitted }
}

const saved = { ...process.env }
afterEach(() => {
  process.env = { ...saved }
  mockSweep.mockReset()
})

describe("Story 4.1 fix DW-15-480 — bramka powierzchni wyzwolenia (fail-closed, 404)", () => {
  it("otwarta wyłącznie z flagą ORAZ instancją testową", () => {
    expect(evaluateSmokeTriggerGate(ON)).toEqual({ enabled: true, basis: "instance_id" })
    expect(
      evaluateSmokeTriggerGate({ GP_SMOKE_JOB_TRIGGERS: "1", DATABASE_URL: "postgres://u@h:55432/gp_mercur_pg_test" })
    ).toEqual({ enabled: true, basis: "database_test" })
    expect(evaluateSmokeTriggerGate({ GP_INSTANCE_ID: "gp-test" })).toEqual({ enabled: false, reason: "flag_missing" })
    expect(evaluateSmokeTriggerGate({ GP_SMOKE_JOB_TRIGGERS: "true", GP_INSTANCE_ID: "gp-test" }).enabled).toBe(false)
    expect(
      evaluateSmokeTriggerGate({ GP_SMOKE_JOB_TRIGGERS: "1", GP_INSTANCE_ID: "gp-prod", DATABASE_URL: "postgres://u@h/gp_mercur" })
    ).toEqual({ enabled: false, reason: "not_test_instance" })
    expect(
      evaluateSmokeTriggerGate({ GP_SMOKE_JOB_TRIGGERS: "1", DATABASE_URL: "postgres://u@h/gp_mercur_test_copy" }).enabled
    ).toBe(false)
  })

  it("tick: bramka zamknięta = 404 (nie 403) i job NIE biegnie", async () => {
    process.env = { ...saved, GP_SMOKE_JOB_TRIGGERS: "", GP_INSTANCE_ID: "gp-test" }
    const { req } = makeReq()
    const res = makeRes()
    await tickPOST(req as never, res as never)
    expect(res.statusCode).toBe(404)
    expect(mockSweep).not.toHaveBeenCalled()
  })

  it("zdarzenie: instancja nietestowa = 404 i nic nie jest emitowane", async () => {
    process.env = { ...saved, GP_SMOKE_JOB_TRIGGERS: "1", GP_INSTANCE_ID: "gp-prod", DATABASE_URL: "postgres://u@h/gp_mercur" }
    const { req, emitted } = makeReq({ entitlement_id: "ent_1" })
    const res = makeRes()
    await eventPOST(req as never, res as never)
    expect(res.statusCode).toBe(404)
    expect(emitted).toHaveLength(0)
  })
})

describe("Story 4.1 fix DW-15-480 — tick sweepera (ta sama funkcja co scheduler)", () => {
  it("bramka otwarta: wywołuje domyślny eksport joba (scheduler) z kontenerem żądania, zwraca liczby i rynki, audytuje", async () => {
    process.env = { ...saved, ...ON }
    mockSweep.mockResolvedValue({
      markets: ["bonbeauty"],
      entitlements_expired: 1,
      entitlements_skipped: 0,
      vouchers_expired: 1,
      vouchers_expiry_orphaned: 0,
    })
    const { req, logs } = makeReq()
    const res = makeRes()
    await tickPOST(req as never, res as never)
    expect(mockSweep).toHaveBeenCalledTimes(1)
    expect(mockSweep.mock.calls[0][0]).toBe(req.scope)
    expect(res.statusCode).toBe(200)
    expect(res.body).toEqual({
      job: "entitlement-expiry-sweeper",
      markets: ["bonbeauty"],
      entitlements_expired: 1,
      entitlements_skipped: 0,
      vouchers_expired: 1,
      vouchers_expiry_orphaned: 0,
    })
    const audit = logs.filter((l) => l.startsWith("[operator-smoke-trigger] "))
    expect(audit).toHaveLength(2)
    const [started, done] = audit.map((l) => JSON.parse(l.slice("[operator-smoke-trigger] ".length)))
    expect(started).toMatchObject({ event: "operator_smoke_trigger", actor_id: "user_op_1", instance_id: "gp-test", outcome: "started" })
    expect(done).toMatchObject({ event: "operator_smoke_trigger", actor_id: "user_op_1", instance_id: "gp-test", outcome: "ok" })
  })

  it("scheduler i wyzwolenie dzielą jedno ciało: trasa importuje domyślny eksport joba, bez kopii logiki", () => {
    const fs = require("node:fs")
    const route = fs.readFileSync(require.resolve("../jobs/entitlement-expiry-sweeper/tick/route"), "utf8")
    expect(route).toMatch(/import entitlementExpirySweeper from "(\.\.\/)+jobs\/entitlement-expiry-sweeper"/)
    expect(route).not.toMatch(/entitlement_instance|UPDATE |SELECT /)
    expect(sweeperJob.config.name).toBe("entitlement-expiry-sweeper")
  })

  it("porażka joba = 500 z audytem outcome=error, bez treści błędu", async () => {
    process.env = { ...saved, ...ON }
    mockSweep.mockRejectedValue(new Error("secret detail ent_42 jan@example.com"))
    const { req, logs } = makeReq()
    const res = makeRes()
    await tickPOST(req as never, res as never)
    expect(res.statusCode).toBe(500)
    expect(JSON.stringify(res.body)).not.toContain("jan@example.com")
    expect(logs.some((l) => l.includes('"outcome":"error"'))).toBe(true)
  })

  it("brak aktora operatora = 401 przed pracą", async () => {
    process.env = { ...saved, ...ON }
    const { req } = makeReq({}, { operatorAuth: undefined })
    const res = makeRes()
    await tickPOST(req as never, res as never)
    expect(res.statusCode).toBe(401)
    expect(mockSweep).not.toHaveBeenCalled()
  })
})

describe("Story 4.1 fix DW-15-480 — zdarzenie booking-confirmed przez event bus", () => {
  it("emituje zdarzenie subscribera entitlement-auto-redeem z payloadem jego kontraktu", async () => {
    process.env = { ...saved, ...ON }
    const { req, emitted, logs } = makeReq({ entitlement_id: "ent_1", market_id: "bonbeauty" })
    const res = makeRes()
    await eventPOST(req as never, res as never)
    expect(BOOKING_CONFIRMED_EVENT).toBe(autoRedeemConfig.event)
    expect(res.statusCode).toBe(200)
    expect(emitted).toEqual([
      { name: "gp.booking.appointment_confirmed.v1", data: { entitlement_id: "ent_1", booking_ref: "smoke-ent_1", market_id: "bonbeauty" } },
    ])
    expect(logs.filter((l) => l.startsWith("[operator-smoke-trigger] "))).toHaveLength(2) // started + ok
  })

  it("brak entitlement_id = 400 i nic nie jest emitowane", async () => {
    process.env = { ...saved, ...ON }
    const { req, emitted } = makeReq({})
    const res = makeRes()
    await eventPOST(req as never, res as never)
    expect(res.statusCode).toBe(400)
    expect(emitted).toHaveLength(0)
  })
})

describe("Story 4.1 fix DW-15-480 — bez nowego wejścia do klasy operator", () => {
  it("trasy leżą pod istniejącym matcherem /admin/operator/*; zbiór matcherów bez zmian", () => {
    expect([...OPERATOR_ENTRY_MATCHERS]).toEqual(["/admin/operator/*", "/admin/recovery"])
  })

  it("runSmokeTrigger bez loggera audytu = 500 przed pracą", async () => {
    const res = makeRes()
    const work = jest.fn()
    await runSmokeTrigger(
      { method: "POST", path: "/x", operatorAuth: { actor_id: "u" }, scope: { resolve: () => undefined } } as never,
      res as never,
      work,
      ON
    )
    expect(res.statusCode).toBe(500)
    expect(work).not.toHaveBeenCalled()
  })

  it("codex fix (KU-78.6): rekord audytu powstaje PRZED pracą", async () => {
    const logs: string[] = []
    const seenAtWork: number[] = []
    const res = makeRes()
    await runSmokeTrigger(
      { method: "POST", path: "/x", operatorAuth: { actor_id: "u" }, scope: { resolve: () => ({ info: (m: string) => logs.push(m) }) } } as never,
      res as never,
      async () => {
        seenAtWork.push(logs.length)
        return { ok: 1 }
      },
      ON
    )
    expect(seenAtWork).toEqual([1])
    expect(logs[0]).toContain('"outcome":"started"')
    expect(res.statusCode).toBe(200)
  })

  it("codex fix (KU-78.6): ujście audytu rzuca = 500 audit_unavailable, job NIE biegnie i nic nie jest emitowane", async () => {
    process.env = { ...saved, ...ON }
    const emitted: unknown[] = []
    const req = {
      method: "POST",
      path: "/admin/operator/smoke/x",
      body: { entitlement_id: "ent_1" },
      operatorAuth: { actor_id: "user_op_1" },
      scope: {
        resolve: (k: string) => {
          if (k === "logger") return { info: () => { throw new Error("sink down") } }
          if (k === Modules.EVENT_BUS) return { emit: async (msg: unknown) => void emitted.push(msg) }
          throw new Error(`unresolvable ${k}`)
        },
      },
    }
    const resTick = makeRes()
    await tickPOST(req as never, resTick as never)
    expect(resTick.statusCode).toBe(500)
    expect(resTick.body).toMatchObject({ type: "audit_unavailable" })
    expect(mockSweep).not.toHaveBeenCalled()
    const resEvent = makeRes()
    await eventPOST(req as never, resEvent as never)
    expect(resEvent.statusCode).toBe(500)
    expect(emitted).toHaveLength(0)
  })
})
