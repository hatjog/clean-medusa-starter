/**
 * v1.17.0 Story 3.5 (fix po checkpoincie S1-R6) — gałęzie pod ZAINSTALOWANYM
 * hookiem RLS (`isContainerRlsHookScoped(container) === true`).
 *
 * Wcześniejsze testy jobów i subscriberów biegły wyłącznie atrapą kontenera
 * bez hooka, czyli przebiegiem sprzed 3.5. Ten plik instaluje hook
 * (`installRlsPoolHook`) na atrapie `PG_CONNECTION` i sprawdza zachowanie
 * nośnika z payloadem RZECZYWISTEGO emitenta.
 */
import { afterEach, beforeEach, describe, expect, it, jest } from "@jest/globals"
import { Modules } from "@medusajs/framework/utils"

import { _resetRingBuffer } from "../../lib/alert-emit"
import { marketContextStorage } from "../../lib/market-context"
import { _resetRlsPoolHook, installRlsPoolHook } from "../../lib/rls-pool-hook"
import {
  isContainerRlsHookScoped,
  resolveEventMarketId,
  SYSTEM_ROSTER_ROW_OUTSIDE_ROSTER_CODE,
} from "../../lib/system-market-roster"
import { SystemMarketContextError } from "../../lib/system-market-context"
import { VOUCHER_MODULE } from "../../modules/voucher"
import voucherClaimedBuyerNotification from "../../subscribers/voucher-claimed-buyer-notification"
import stripePaymentAudit, { hydrateStripePaymentAuditPayload } from "../../subscribers/stripe-payment-audit"
import commissionAuditLog from "../../subscribers/commission-audit-log"

type Raw = (sql: string, bindings?: unknown[]) => Promise<unknown>

function hookedPg(raw: Raw = async () => ({ rows: [] })) {
  const pg = {
    raw,
    client: {
      acquireConnection: async () => ({ query: async () => ({ rows: [] }) }),
      releaseConnection: async () => undefined,
    },
  }
  installRlsPoolHook(pg as never)
  return pg
}

function logger() {
  return { info: jest.fn(), warn: jest.fn(), error: jest.fn() }
}

function container(entries: Record<string, unknown>) {
  return {
    resolve: (key: string) => {
      if (key in entries) return entries[key]
      throw new Error(`not registered: ${key}`)
    },
  }
}

const roster = (markets: string[]) => ({ listActive: async () => markets })

const env = { ...process.env }
beforeEach(() => {
  process.env.GP_INSTANCE_ID = "gp-test"
  _resetRlsPoolHook()
  _resetRingBuffer()
})
afterEach(() => {
  process.env = { ...env }
  _resetRlsPoolHook()
})

describe("Story 3.5 fix — resolveEventMarketId", () => {
  it("rynek zdarzenia > odziedziczony; brak obu = null; rozjazd = odmowa", async () => {
    expect(resolveEventMarketId("mkt_a")).toBe("mkt_a")
    expect(resolveEventMarketId(undefined)).toBeNull()
    await marketContextStorage.run({ market_id: "mkt_b" }, async () => {
      expect(resolveEventMarketId(undefined)).toBe("mkt_b")
      expect(resolveEventMarketId("mkt_b")).toBe("mkt_b")
      expect(() => resolveEventMarketId("mkt_a")).toThrow(/GP_SYSTEM_EVENT_MARKET_MISMATCH|różny od rynku nośnika/)
    })
  })
})

describe("Story 3.5 fix (HIGH) — voucher-claimed-buyer-notification pod hookiem RLS", () => {
  // Payload dokładnie taki, jaki wysyłał emitent przed fixem
  // (api/store/vouchers/[code]/claim/route.ts): bez market_id.
  const emitterPayloadWithoutMarket = {
    voucher_id: "BB-2026",
    voucher_code: "BB-2026",
    claimed_at: "2026-11-28T10:00:00.000Z",
  }

  function build() {
    const seenMarkets: Array<string | undefined> = []
    const findBuyerClaimSource = jest.fn(async () => {
      seenMarkets.push(marketContextStorage.getStore()?.market_id)
      return {
        buyer_email: "buyer@example.com",
        buyer_locale: "pl",
        seller_name: "BonBeauty",
        seller_handle: "bonbeauty",
        service_title: "Masaz",
        claimed_at: "2026-11-28T10:00:00.000Z",
        voucher_code: "BB-2026",
        market_id: "bonbeauty",
      }
    })
    const createNotifications = jest.fn(async () => ({ id: "noti_1" }))
    const log = logger()
    const c = container({
      __pg_connection__: hookedPg(),
      logger: log,
      [VOUCHER_MODULE]: { findBuyerClaimSource },
      [Modules.NOTIFICATION]: { createNotifications },
    })
    return { c, findBuyerClaimSource, createNotifications, seenMarkets }
  }

  it("hook jest widoczny dla powierzchni (warunek wejścia w gałąź)", () => {
    expect(isContainerRlsHookScoped(build().c as never)).toBe(true)
  })

  it("payload emitenta bez market_id w kontekście żądania /store ⇒ odczyt w rynku nośnika i mail wychodzi", async () => {
    const { c, createNotifications, seenMarkets } = build()
    await marketContextStorage.run({ market_id: "bonbeauty" }, () =>
      voucherClaimedBuyerNotification({
        event: { name: "voucher.claimed", data: emitterPayloadWithoutMarket, metadata: {} },
        container: c,
      } as never)
    )
    expect(seenMarkets).toEqual(["bonbeauty"])
    expect(createNotifications).toHaveBeenCalledTimes(1)
  })

  it("payload z market_id (emitent po fixie) bez dziedziczonego kontekstu ⇒ mail wychodzi", async () => {
    const { c, createNotifications, seenMarkets } = build()
    await voucherClaimedBuyerNotification({
      event: { name: "voucher.claimed", data: { ...emitterPayloadWithoutMarket, market_id: "bonbeauty" }, metadata: {} },
      container: c,
    } as never)
    expect(seenMarkets).toEqual(["bonbeauty"])
    expect(createNotifications).toHaveBeenCalledTimes(1)
  })

  it("bez rynku w payloadzie i bez kontekstu ⇒ nazwana odmowa nośnika, zero odczytu", async () => {
    const { c, findBuyerClaimSource, createNotifications } = build()
    await expect(
      voucherClaimedBuyerNotification({
        event: { name: "voucher.claimed", data: emitterPayloadWithoutMarket, metadata: {} },
        container: c,
      } as never)
    ).rejects.toBeInstanceOf(SystemMarketContextError)
    expect(findBuyerClaimSource).not.toHaveBeenCalled()
    expect(createNotifications).not.toHaveBeenCalled()
  })
})

describe("Story 3.5 fix (MEDIUM) — stripe-payment-audit pod hookiem RLS", () => {
  it("rynek z payloadu spoza rosteru ⇒ GP_SYSTEM_ROW_OUTSIDE_ROSTER, bez przebiegu w jego kontekście", async () => {
    const raw = jest.fn(async () => ({ rows: [] }))
    const log = logger()
    const c = container({
      __pg_connection__: hookedPg(raw as Raw),
      logger: log,
      gp_market_loader: roster(["bonbeauty"]),
    })
    await expect(
      stripePaymentAudit({
        event: {
          name: "payment.captured",
          data: { event_id: "e1", payment_intent_id: "pi_1", request_id: "r1", market_id: "obcy" },
          metadata: {},
        },
        container: c,
      } as never)
    ).rejects.toThrow(SYSTEM_ROSTER_ROW_OUTSIDE_ROSTER_CODE)
    expect(raw).not.toHaveBeenCalled()
  })

  it("komplet identyfikatorów bez market_id: requireMarket wymusza hydratację rynku z bazy", async () => {
    const raw = jest.fn(async () => ({
      rows: [{ payment_id: "pay_1", order_metadata: { gp: { market_id: "bonbeauty" } } }],
    }))
    const data = { event_id: "e1", payment_intent_id: "pi_1", request_id: "r1", id: "pay_1" }
    const c = container({ __pg_connection__: { raw } })
    const legacy = await hydrateStripePaymentAuditPayload("payment.captured", data as never, c, logger())
    expect((legacy as Record<string, unknown>).market_id).toBeUndefined()
    expect(raw).not.toHaveBeenCalled()

    const scoped = await hydrateStripePaymentAuditPayload("payment.captured", data as never, c, logger(), {
      requireMarket: true,
    })
    expect((scoped as Record<string, unknown>).market_id).toBe("bonbeauty")
  })
})

describe("Story 3.5 fix (MEDIUM) — commission-audit-log pod hookiem RLS", () => {
  function build(sellerMarket: string) {
    const inserts: unknown[][] = []
    const raw = jest.fn(async (sql: string, bindings?: unknown[]) => {
      if (sql.includes("to_regclass")) return { rows: [{ regclass: "commission_audit_log" }] }
      if (sql.includes("from seller where id")) return { rows: [{ market_id: sellerMarket }] }
      if (sql.includes("insert into commission_audit_log")) {
        inserts.push(bindings ?? [])
        return { rows: [] }
      }
      return { rows: [] }
    })
    const log = logger()
    const c = container({
      __pg_connection__: hookedPg(raw as Raw),
      logger: log,
      gp_market_loader: roster(["mkt_a", "mkt_b"]),
    })
    return { c, inserts, log }
  }

  it("rynek sprzedawcy w rosterze ⇒ dokładnie jeden wpis, bez sygnału OUTSIDE_ROSTER", async () => {
    const { c, inserts, log } = build("mkt_b")
    await commissionAuditLog({ event: { name: "commission.created", data: { seller_id: "sel_1", id: "cl_1" } }, container: c } as never)
    expect(inserts).toHaveLength(1)
    expect(JSON.stringify(log.error.mock.calls)).not.toContain(SYSTEM_ROSTER_ROW_OUTSIDE_ROSTER_CODE)
  })

  it("rynek sprzedawcy spoza rosteru ⇒ zero wpisów i NAZWANY sygnał ERROR (nie ciche pominięcie)", async () => {
    const { c, inserts, log } = build("mkt_obcy")
    await commissionAuditLog({ event: { name: "commission.created", data: { seller_id: "sel_1", id: "cl_1" } }, container: c } as never)
    expect(inserts).toHaveLength(0)
    expect(JSON.stringify(log.error.mock.calls)).toContain(SYSTEM_ROSTER_ROW_OUTSIDE_ROSTER_CODE)
  })
})
