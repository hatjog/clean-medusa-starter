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
    // fix 4.2 #9: envelope.v1 scope.vendor_id/location_id = null albo niepusty string.
    ["scope.vendor_id liczbą", { scope: { instance_id: "gp-test", market_id: "bonbeauty", vendor_id: 42 } }],
    ["scope.location_id obiektem", { scope: { instance_id: "gp-test", market_id: "bonbeauty", location_id: {} } }],
    ["scope.vendor_id pusty", { scope: { instance_id: "gp-test", market_id: "bonbeauty", vendor_id: "" } }],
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

  it("scope.vendor_id/location_id null albo niepusty string przechodzi walidację (fix 4.2 #9)", () => {
    const ok = validateOutboxEnvelope(
      envelope({ scope: { instance_id: "gp-test", market_id: "bonbeauty", vendor_id: "sel_1", location_id: null } })
    )
    expect(ok.scope.vendor_id).toBe("sel_1")
  })

  describe("konflikt klucza idempotencji (fix 4.2 #5)", () => {
    function trxWith(existing: Array<Record<string, unknown>>) {
      const calls: string[] = []
      const trx = {
        isTransaction: true,
        raw: async (s: string) => {
          calls.push(s)
          return { rows: s.includes("INSERT INTO domain_event_outbox") ? [] : existing }
        },
      }
      return { trx, calls }
    }
    it("powtórka tej samej koperty = inserted:false bez błędu", async () => {
      const { trx, calls } = trxWith([{ event_type: "gp.entitlements.entitlement_state_changed.v1", same_envelope: true }])
      expect(await appendOutboxEvent(trx, envelope())).toMatchObject({ inserted: false })
      expect(calls[1]).toContain("envelope =")
    })
    it("inny event_type pod tym samym kluczem = GP_OUTBOX_IDEMPOTENCY_CONFLICT", async () => {
      const { trx } = trxWith([{ event_type: "gp.entitlements.entitlement_voided.v1", same_envelope: false }])
      expect(await codeOf(appendOutboxEvent(trx, envelope()))).toBe("GP_OUTBOX_IDEMPOTENCY_CONFLICT")
    })
    it("ten sam event_type, inna koperta = GP_OUTBOX_IDEMPOTENCY_CONFLICT", async () => {
      const { trx } = trxWith([{ event_type: "gp.entitlements.entitlement_state_changed.v1", same_envelope: false }])
      expect(await codeOf(appendOutboxEvent(trx, envelope()))).toBe("GP_OUTBOX_IDEMPOTENCY_CONFLICT")
    })
  })

  it("wsad przekaźnika filtruje uprawnienia po należności GŁOWY w SQL (fix 4.2 #18)", async () => {
    const calls: Array<{ s: string; b: readonly unknown[] }> = []
    const trx = {
      isTransaction: true,
      raw: async (s: string, b: readonly unknown[] = []) => {
        calls.push({ s, b })
        return { rows: s.includes("pg_try_advisory_xact_lock") ? [{ locked: true }] : [] }
      },
    }
    const db = { raw: trx.raw, transaction: async <T,>(w: (t: typeof trx) => Promise<T>) => w(trx) }
    const at = new Date("2026-11-28T12:00:00.000Z")
    await relayOutboxForMarket(db as never, { instanceId: "i", marketId: "m", now: () => at, publish: async () => undefined, alarm: async () => undefined })
    const select = calls.find((c) => c.s.includes("FROM domain_event_outbox o"))!
    expect(select.s).toMatch(/first_value\(o\.next_attempt_at\)/)
    expect(select.s).toMatch(/head_next_attempt_at <= \?::timestamptz/)
    // toKnexPositionalSql układa wiązania w kolejności wystąpienia w SQL ($4 przed $3).
    expect(select.b).toEqual(["i", "m", at.toISOString(), 200])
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
