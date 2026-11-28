/**
 * Story 4.2 AC3 (NFR-4) — API outboxu: nierozwiązany uchwyt transakcji, szyna albo połączenie
 * dają nazwany błąd z kodem, nie ciche `catch → undefined`. Koperta poza `envelope.v1`
 * albo poza `gp.entitlements.*` jest odmową z kodem.
 */
import { describe, expect, it } from "@jest/globals"

import {
  appendOutboxEvent,
  consumeOutboxEventOnce,
  DomainEventOutboxError,
  outboxBackoffMs,
  outboxIdOf,
  relayOutboxForMarket,
  validateOutboxEnvelope,
} from "../domain-event-outbox"
import { runDomainEventOutboxRelay } from "../../../jobs/domain-event-outbox-relay"

function envelope(over: Record<string, unknown> = {}) {
  return {
    schema_version: "1",
    event_type: "gp.entitlements.entitlement_state_changed.v1",
    occurred_at: "2026-11-28T10:00:00.000Z",
    actor: "system",
    scope: { instance_id: "gp-test", market_id: "bonbeauty" },
    idempotency_key: "ent_1:ISSUED->ACTIVE",
    payload: { entitlement_id: "ent_1", from_state: "ISSUED", to_state: "ACTIVE" },
    ...over,
  }
}

async function codeOf(p: Promise<unknown> | (() => unknown)): Promise<string | undefined> {
  try {
    await (typeof p === "function" ? p() : p)
  } catch (err) {
    return (err as DomainEventOutboxError).error_code
  }
  return undefined
}

describe("Story 4.2 — API outboxu toru pieniądza (unit)", () => {
  it("koperta envelope.v1 toru pieniądza przechodzi walidację", () => {
    expect(validateOutboxEnvelope(envelope()).payload.entitlement_id).toBe("ent_1")
  })

  it("zdarzenie spoza gp.entitlements.* = GP_OUTBOX_EVENT_OUT_OF_SCOPE (market_created poza outboxem)", async () => {
    expect(await codeOf(() => validateOutboxEnvelope(envelope({ event_type: "gp.core.market_created.v1" })))).toBe(
      "GP_OUTBOX_EVENT_OUT_OF_SCOPE"
    )
  })

  it.each([
    ["nieznany klucz", { extra: 1 }],
    ["schema_version", { schema_version: "2" }],
    ["occurred_at", { occurred_at: "wczoraj" }],
    ["actor", { actor: "robot" }],
    ["scope bez rynku", { scope: { instance_id: "gp-test" } }],
    ["brak entitlement_id", { payload: {} }],
    ["brak idempotency_key", { idempotency_key: "" }],
  ])("koperta niezgodna (%s) = GP_OUTBOX_ENVELOPE_INVALID", async (_n, over) => {
    expect(await codeOf(() => validateOutboxEnvelope(envelope(over)))).toBe("GP_OUTBOX_ENVELOPE_INVALID")
  })

  it("brak uchwytu transakcji = GP_OUTBOX_TRANSACTION_REQUIRED", async () => {
    expect(await codeOf(appendOutboxEvent(undefined, envelope()))).toBe("GP_OUTBOX_TRANSACTION_REQUIRED")
  })

  it("uchwyt spoza transakcji (zapis post-COMMIT) = GP_OUTBOX_TRANSACTION_REQUIRED, bez zapytania", async () => {
    const sent: string[] = []
    const knex = { raw: async (s: string) => (sent.push(s), { rows: [] }) }
    expect(await codeOf(appendOutboxEvent(knex, envelope()))).toBe("GP_OUTBOX_TRANSACTION_REQUIRED")
    expect(sent).toEqual([])
  })

  it("zapis w transakcji: SQL pozycyjny Knexa, deterministyczny outbox_id", async () => {
    const calls: Array<{ s: string; b: readonly unknown[] }> = []
    const trx = { isTransaction: true, raw: async (s: string, b: readonly unknown[] = []) => (calls.push({ s, b }), { rows: [{ outbox_id: "x" }] }) }
    const r = await appendOutboxEvent(trx, envelope())
    expect(r).toEqual({ outbox_id: outboxIdOf("gp-test", "bonbeauty", "ent_1:ISSUED->ACTIVE"), inserted: true })
    expect(calls[0].s).toContain("INSERT INTO domain_event_outbox")
    expect(calls[0].s).not.toMatch(/\$\d/)
    expect(calls[0].b[0]).toBe(r.outbox_id)
  })

  it("konsument bez transakcji = GP_OUTBOX_TRANSACTION_REQUIRED", async () => {
    expect(
      await codeOf(consumeOutboxEventOnce({ raw: async () => ({ rows: [] }) }, { consumer: "c", outbox_id: "o", instance_id: "i", market_id: "m" }, async () => undefined))
    ).toBe("GP_OUTBOX_TRANSACTION_REQUIRED")
  })

  it("przekaźnik bez transaction() = GP_OUTBOX_CONNECTION_UNRESOLVED", async () => {
    expect(
      await codeOf(relayOutboxForMarket({ raw: async () => ({ rows: [] }) }, { instanceId: "i", marketId: "m", publish: async () => undefined, alarm: async () => undefined }))
    ).toBe("GP_OUTBOX_CONNECTION_UNRESOLVED")
  })

  it("odstęp ponowienia rośnie wykładniczo", () => {
    expect([1, 2, 3].map((n) => outboxBackoffMs(n, 1000))).toEqual([1000, 2000, 4000])
  })

  describe("job przekaźnika — rozwiązanie zależności (NFR-4)", () => {
    const env = { GP_INSTANCE_ID: "gp-test" } as NodeJS.ProcessEnv
    it("brak GP_INSTANCE_ID = GP_OUTBOX_INSTANCE_UNCONFIGURED", async () => {
      expect(await codeOf(runDomainEventOutboxRelay({ resolve: () => ({}) } as never, { env: {} as NodeJS.ProcessEnv }))).toBe(
        "GP_OUTBOX_INSTANCE_UNCONFIGURED"
      )
    })
    it("nierozwiązany PG_CONNECTION = GP_OUTBOX_CONNECTION_UNRESOLVED", async () => {
      const container = { resolve: () => { throw new Error("not registered") } }
      expect(await codeOf(runDomainEventOutboxRelay(container as never, { env }))).toBe("GP_OUTBOX_CONNECTION_UNRESOLVED")
    })
    it("nierozwiązana szyna = GP_OUTBOX_BUS_UNRESOLVED", async () => {
      const container = {
        resolve: (k: string) => {
          if (k === "__pg_connection__") return { raw: async () => ({ rows: [] }), transaction: async () => undefined }
          throw new Error(`not registered ${k}`)
        },
      }
      expect(await codeOf(runDomainEventOutboxRelay(container as never, { env }))).toBe("GP_OUTBOX_BUS_UNRESOLVED")
    })
  })
})
