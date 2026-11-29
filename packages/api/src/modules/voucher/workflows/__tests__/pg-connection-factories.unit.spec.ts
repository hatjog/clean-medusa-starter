/**
 * v1.17.0 Story 4.1 (AD-81, FR-7/FR-13/FR-14, NFR-4, DW-15-405) — fabryki toru
 * pieniądza rozwiązują uchwyt bazy WYŁĄCZNIE przez
 * `ContainerRegistrationKeys.PG_CONNECTION`.
 *
 * Scope z Knex-mockiem pod `PG_CONNECTION` (kształt instancji Knexa: `client`
 * z `acquireConnection`/`releaseConnection`, bez `connect`) — fabryki tworzą się
 * bez błędu rozwiązania i wykonują zapytanie przez połączenie wydane przez tę
 * pulę. Scope bez rejestracji — nazwany błąd fabryki, nie cichy `undefined`.
 * Scope z samym `__pg_pool__` — też nazwany błąd (brak fallbacku).
 */
import { ContainerRegistrationKeys, Modules } from "@medusajs/framework/utils"

import {
  MONEY_PATH_PG_CONNECTION_KEY,
  MONEY_PATH_PG_CONNECTION_UNREGISTERED,
  MoneyPathPgConnectionError,
  resolveMoneyPathPgPool,
} from "../../../../lib/rls-connection-source"
import {
  createExpireEntitlementOperationFromScope,
  createPreExpiryNotifierFromScope,
} from "../expire-entitlement"
import { createRefundEntitlementOperationFromScope } from "../refund-entitlement"
import { createRedeemEntitlementWorkflowFromScope } from "../redeem-entitlement"
import { createRedeemPartialOperationFromScope } from "../redeem-partial-entitlement"
import { createIssueRetentionWorkflowFromScope } from "../issue-retention"
import { createReissueLostCodeWorkflowFromScope } from "../reissue-lost-code"
import entitlementExpirySweeper from "../../../../jobs/entitlement-expiry-sweeper"
import onBookingConfirmed from "../../../../subscribers/entitlement-auto-redeem"

type Query = { sql: string; params?: unknown[] }

function makeKnexMock(rowsFor: (sql: string) => unknown[] = () => []) {
  const queries: Query[] = []
  const counters = { acquired: 0, released: 0 }
  const connection = {
    async query(sql: string, params?: unknown[]) {
      queries.push({ sql, params })
      const rows = rowsFor(sql)
      return { rows, rowCount: rows.length }
    },
  }
  const knex = {
    raw: async () => {
      throw new Error("knex.raw must not be used by money-path factories")
    },
    client: {
      acquireConnection: async () => {
        counters.acquired++
        return connection
      },
      releaseConnection: async () => {
        counters.released++
      },
    },
  }
  return { knex, queries, counters }
}

function scopeWith(registrations: Record<string, unknown>) {
  const resolved: string[] = []
  return {
    resolved,
    resolve(key: string): unknown {
      resolved.push(key)
      if (key in registrations) return registrations[key]
      // Story 4.3 (KU-59.5): fabryka producenta wymaga szyny zdarzeń — brak =
      // nazwana odmowa. Ten test bada uchwyt bazy, więc szyna jest obecna.
      if (key === Modules.EVENT_BUS) return { emit: async () => undefined }
      throw new Error(`AwilixResolutionError: Could not resolve '${key}'`)
    },
  }
}

const silentLogger = { info() {}, warn() {}, error() {} }

const FACTORIES: Array<[string, (scope: { resolve: (k: string) => unknown }) => unknown]> = [
  ["createExpireEntitlementOperationFromScope", createExpireEntitlementOperationFromScope],
  ["createPreExpiryNotifierFromScope", createPreExpiryNotifierFromScope],
  ["createRefundEntitlementOperationFromScope", createRefundEntitlementOperationFromScope],
  ["createRedeemEntitlementWorkflowFromScope", createRedeemEntitlementWorkflowFromScope],
  ["createRedeemPartialOperationFromScope", createRedeemPartialOperationFromScope],
  ["createIssueRetentionWorkflowFromScope", createIssueRetentionWorkflowFromScope],
  ["createReissueLostCodeWorkflowFromScope", createReissueLostCodeWorkflowFromScope],
]

describe("Story 4.1 — klucz uchwytu toru pieniądza", () => {
  it("MONEY_PATH_PG_CONNECTION_KEY === ContainerRegistrationKeys.PG_CONNECTION", () => {
    expect(MONEY_PATH_PG_CONNECTION_KEY).toBe(ContainerRegistrationKeys.PG_CONNECTION)
  })
})

describe("Story 4.1 AC3 — fabryki ze scope'u żywego procesu (PG_CONNECTION)", () => {
  it.each(FACTORIES)("%s tworzy się bez błędu rozwiązania i nie sięga po __pg_pool__", (_name, factory) => {
    const { knex } = makeKnexMock()
    const scope = scopeWith({ [ContainerRegistrationKeys.PG_CONNECTION]: knex })
    expect(() => factory(scope)).not.toThrow()
    expect(scope.resolved).toContain(ContainerRegistrationKeys.PG_CONNECTION)
    expect(scope.resolved).not.toContain("__pg_pool__")
  })

  it.each(FACTORIES)("%s bez rejestracji PG_CONNECTION rzuca nazwany błąd fabryki (NFR-4)", (name, factory) => {
    const scope = scopeWith({})
    let caught: unknown
    try {
      factory(scope)
    } catch (err) {
      caught = err
    }
    expect(caught).toBeInstanceOf(MoneyPathPgConnectionError)
    expect((caught as MoneyPathPgConnectionError).error_code).toBe(MONEY_PATH_PG_CONNECTION_UNREGISTERED)
    expect((caught as MoneyPathPgConnectionError).consumer).toBe(name)
    expect((caught as Error).message).toContain(name)
  })

  it.each(FACTORIES)("%s z samym `__pg_pool__` w scope NIE bierze go jako fallbacku", (_name, factory) => {
    const pool = { connect: jest.fn() }
    const scope = scopeWith({ __pg_pool__: pool })
    expect(() => factory(scope)).toThrow(MoneyPathPgConnectionError)
    expect(scope.resolved).not.toContain("__pg_pool__")
    expect(pool.connect).not.toHaveBeenCalled()
  })

  it("PG_CONNECTION bez sterownika (brak acquireConnection) = nazwany błąd, nie cichy undefined", () => {
    const scope = scopeWith({ [ContainerRegistrationKeys.PG_CONNECTION]: { raw: async () => [] } })
    expect(() => resolveMoneyPathPgPool(scope, "probe")).toThrow(MoneyPathPgConnectionError)
  })

  it("PG_CONNECTION zarejestrowany jako null = nazwany błąd", () => {
    const scope = scopeWith({ [ContainerRegistrationKeys.PG_CONNECTION]: null })
    expect(() => resolveMoneyPathPgPool(scope, "probe")).toThrow(/PG_CONNECTION/)
  })

  it("operacja wygaśnięcia wykonuje zapytanie przez pulę PG_CONNECTION (dialekt $N surowego połączenia)", async () => {
    const { knex, queries, counters } = makeKnexMock()
    const scope = scopeWith({ [ContainerRegistrationKeys.PG_CONNECTION]: knex })
    const op = createExpireEntitlementOperationFromScope(scope)
    await op
      .expire({ entitlement_id: "ent_probe", voucher_net_minor: undefined, voucher_vat_minor: undefined })
      .catch(() => undefined) // brak wiersza = błąd domeny, nie błąd rozwiązania
    expect(counters.acquired).toBeGreaterThanOrEqual(1)
    expect(counters.released).toBe(counters.acquired)
    expect(queries[0].sql).toBe("BEGIN")
    const forUpdate = queries.find((q) => /entitlement_instance/i.test(q.sql))
    expect(forUpdate?.params).toContain("ent_probe")
    expect(forUpdate?.sql).toMatch(/\$1/)
  })
})

describe("Story 4.1 AC4 (jednostkowo) — sweeper i entitlement-auto-redeem przez PG_CONNECTION", () => {
  it("tick sweepera z 1 kandydatem: tablica stanów idzie surowym połączeniem, kandydat przechodzi przez fabrykę wygaśnięcia", async () => {
    const { knex, queries, counters } = makeKnexMock((sql) =>
      /expires_at < NOW\(\)/.test(sql) && /SELECT id, market_id/.test(sql)
        ? [{ id: "ent_candidate", market_id: "bonbeauty" }]
        : /count\(\*\)/.test(sql)
          ? [{ n: "0" }]
          : []
    )
    const container = scopeWith({
      [ContainerRegistrationKeys.PG_CONNECTION]: knex,
      logger: silentLogger,
    })
    // fix DW-15-480 (ADR-273): tick zwraca podsumowanie (liczby + rynki) dla wyzwolenia smoke.
    await expect(entitlementExpirySweeper(container as never)).resolves.toMatchObject({
      entitlements_skipped: expect.any(Number),
      markets: expect.any(Array),
    })
    const candidates = queries.find((q) => /SELECT id, market_id/.test(q.sql))
    expect(Array.isArray(candidates?.params?.[0])).toBe(true)
    expect(queries.some((q) => q.params?.includes("ent_candidate"))).toBe(true)
    expect(counters.acquired).toBeGreaterThanOrEqual(2)
    expect(container.resolved).not.toContain("__pg_pool__")
    expect(container.resolved).not.toContain("pg")
  })

  it("tick sweepera bez rejestracji PG_CONNECTION rzuca nazwany błąd (nie cichy skip)", async () => {
    const container = scopeWith({ logger: silentLogger })
    await expect(entitlementExpirySweeper(container as never)).rejects.toBeInstanceOf(
      MoneyPathPgConnectionError
    )
  })

  it("entitlement-auto-redeem czyta policy_snapshot przez PG_CONNECTION, bez błędu rozwiązania", async () => {
    const warnings: string[] = []
    const { knex, queries } = makeKnexMock()
    const container = scopeWith({
      [ContainerRegistrationKeys.PG_CONNECTION]: knex,
      logger: { info() {}, warn: (m: string) => warnings.push(m), error() {} },
    })
    await onBookingConfirmed({
      event: { name: "gp.booking.appointment_confirmed.v1", data: { entitlement_id: "ent_ar", booking_ref: "bk_1" } },
      container,
    } as never)
    expect(queries.some((q) => /SELECT policy_snapshot/.test(q.sql) && q.params?.[0] === "ent_ar")).toBe(true)
    expect(warnings.join("\n")).not.toMatch(/Could not resolve|__pg_pool__|PG_CONNECTION/)
    expect(container.resolved).not.toContain("__pg_pool__")
  })
})
