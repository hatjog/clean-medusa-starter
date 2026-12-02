/**
 * v1.17.0 Story 5.4 (FR-14 T2, AD-65, ADR-257 pkt 4, DW-15-111) — `redemption_id`
 * jest digestem sha256 ≥ 128 bitów z JEDNEGO helpera, na OBU ścieżkach realizacji.
 *
 * Asercje na WARTOŚCI WYPŁYWAJĄCEJ (identyfikator w kopercie / rekordzie), nie
 * na warunku: mutant przywracający `RDM-` + prefiks < 32 hex w którymkolwiek
 * generatorze czerwieni ten plik (KU-65.1, evidence/5-4/ku-65-1-mutant-prefiksu.md).
 */
import { afterAll, beforeAll, describe, expect, it, jest } from "@jest/globals"
import { handleStateOutboxSql, outboxEvents } from "../../../__tests__/helpers/state-event-outbox-fake"
import { minorUnits } from "../../../lib/payment/numeric-minor"
import {
  REDEMPTION_ID_MIN_HEX_LENGTH,
  buildRedemptionDigest,
  isDigestRedemptionId,
} from "../../../lib/payment/redemption-id"
import { EntitlementInstanceState, EntitlementType } from "../models/entitlement"
import { PostgresRedeemEntitlementStore, RedeemEntitlementWorkflow } from "../workflows/redeem-entitlement"
import {
  InMemoryRedeemPartialStore,
  RedeemPartialEntitlementOperation,
  REDEMPTION_ID_COLLISION_REASON,
  REDEMPTION_KIND_REDEMPTION,
  REDEMPTION_KIND_REVERSAL,
  RedemptionIdCollisionError,
  buildRedemptionId,
} from "../workflows/redeem-partial-entitlement"

// GP_INSTANCE_ID tylko na czas tego pliku — --runInBand dzieli process.env między suitami.
const PRIOR_INSTANCE_ID = process.env.GP_INSTANCE_ID
beforeAll(() => { process.env.GP_INSTANCE_ID = PRIOR_INSTANCE_ID ?? "gp-test" })
afterAll(() => {
  if (PRIOR_INSTANCE_ID === undefined) delete process.env.GP_INSTANCE_ID
  else process.env.GP_INSTANCE_ID = PRIOR_INSTANCE_ID
})

const HEX = /^[0-9a-f]+$/

function assertDigestId(id: string): void {
  expect(id).toHaveLength(64)
  expect(id.length).toBeGreaterThanOrEqual(REDEMPTION_ID_MIN_HEX_LENGTH)
  expect(id).toMatch(HEX)
  expect(id).not.toMatch(/^RDM-/)
  expect(isDigestRedemptionId(id)).toBe(true)
}

async function autoRedeemRedemptionId(): Promise<string> {
  let state: EntitlementInstanceState = EntitlementInstanceState.ACTIVE
  const row = {
    id: "ent_5_4_auto", policy_snapshot: { transferability: "bearer", amount_minor: 25000, currency_code: "PLN" },
    order_id: "ord_5_4", market_id: "bonbeauty", recipient_customer_id: null,
  }
  const client = {
    async query<T = Record<string, unknown>>(sql: string, params: ReadonlyArray<unknown> = []) {
      const statement = sql.trim()
      const outbox = handleStateOutboxSql(client, sql, params)
      if (outbox) return outbox as unknown as { rows: T[]; rowCount: number }
      if (statement.startsWith("SELECT id, state, policy_snapshot")) return { rows: [{ ...row, state }] as T[], rowCount: 1 }
      if (statement.startsWith("UPDATE entitlement_instance")) state = params[2] as EntitlementInstanceState
      return { rows: [] as T[], rowCount: 1 }
    },
    release: jest.fn(),
  }
  const workflow = new RedeemEntitlementWorkflow(new PostgresRedeemEntitlementStore({ connect: async () => client }), { emit: jest.fn<(e: unknown) => Promise<void>>().mockResolvedValue(undefined) })
  await workflow.redeem({ entitlement_id: row.id, booking_ref: "booking-5-4", now: new Date("2026-12-01T10:00:00Z") })
  const redeemed = outboxEvents(client).find((e) => e.event_type === "gp.entitlements.entitlement_redeemed.v1")
  return (redeemed?.payload as { redemption_id: string }).redemption_id
}

describe("Story 5.4 AC2 — redemption_id = digest sha256 ≥ 128 bitów z jednego helpera", () => {
  it("helper zwraca 64 hex, deterministycznie, różny dla różnego preimage", () => {
    const a = buildRedemptionDigest(["ent_1", "key_1", "REDEMPTION"])
    assertDigestId(a)
    expect(a).toHaveLength(64)
    expect(buildRedemptionDigest(["ent_1", "key_1", "REDEMPTION"])).toBe(a)
    expect(buildRedemptionDigest(["ent_1", "key_2", "REDEMPTION"])).not.toBe(a)
    expect(a).not.toContain("key_1") // preimage nie jest id
  })

  it("helper odmawia pustego preimage", () => {
    expect(() => buildRedemptionDigest([])).toThrow()
    expect(() => buildRedemptionDigest(["ent", ""])).toThrow()
  })

  it("ścieżka częściowa (redeem-partial-entitlement.ts) — identyfikator z helpera, kind rozróżnia", () => {
    const redemption = buildRedemptionId("ent_1", "key_1", REDEMPTION_KIND_REDEMPTION)
    const reversal = buildRedemptionId("ent_1", "key_1", REDEMPTION_KIND_REVERSAL)
    assertDigestId(redemption)
    assertDigestId(reversal)
    expect(redemption).toBe(buildRedemptionDigest(["ent_1", "key_1", "REDEMPTION"]))
    expect(reversal).not.toBe(redemption)
  })

  it("ścieżka pełna auto-redeem (redeem-entitlement.ts) — redemption_id w kopercie z helpera", async () => {
    const id = await autoRedeemRedemptionId()
    assertDigestId(id)
    expect(id).toBe(buildRedemptionDigest(["entitlement:ent_5_4_auto:auto-redeem:booking-5-4"]))
  })

  it.each(["partial", "full", "reverse", "correct"] as const)(
    "r3 — zapis %s zachowuje pełny digest właściwego preimage",
    async (operation) => {
      const code = "GP-5-4-R3"
      const store = new InMemoryRedeemPartialStore([{
        id: "ent_r3", entitlement_type: operation === "correct" ? EntitlementType.VOUCHER_SERVICE : EntitlementType.VOUCHER_AMOUNT,
        state: EntitlementInstanceState.ACTIVE, remaining_amount: operation === "correct" ? 1 : 300,
        policy_snapshot: { transferability: "bearer", voucher_code: code, amount_minor: minorUnits(300) },
        vat_classification: "MPV", market_id: "bonbeauty", sales_channel_id: "sc_bonbeauty",
        vendor_id: null, location_id: null, recipient_customer_id: null,
      }])
      const op = new RedeemPartialEntitlementOperation({
        store, events: { emit: async () => { throw new Error("zapis poza outboxem") } },
        clock: () => new Date("2026-12-02T10:00:00Z"),
      })
      const redeemed = await op.redeem({
        entitlement_id: "ent_r3", amount_minor: operation === "correct" ? undefined : operation === "partial" ? 100 : 300,
        redeem_full: operation === "correct",
        idempotency_key: "r3-key", currency: "PLN", voucher_net_minor: 244, voucher_vat_minor: 56,
        market_id: "bonbeauty", sales_channel_id: "sc_bonbeauty",
      })
      assertDigestId(redeemed.redemption_id)
      if (operation === "reverse") {
        const reversed = await op.reverse({
          reverses_redemption_id: redeemed.redemption_id,
          currency: "PLN", voucher_net_minor: 244, voucher_vat_minor: 56,
        })
        assertDigestId(reversed.redemption_id)
      }
      if (operation === "correct") {
        const corrected = await op.correct({ voucher_code: code, actor: "vendor" })
        assertDigestId(corrected.redemption_id)
      }
      const rows = store.listRedemptions()
      expect(rows).toHaveLength(operation === "reverse" || operation === "correct" ? 2 : 1)
      for (const row of rows) {
        assertDigestId(row.redemption_id)
        expect(row.redemption_id).toBe(buildRedemptionDigest([
          row.entitlement_id, row.idempotency_key, row.kind,
        ]))
      }
    }
  )
})

describe("Story 5.4 AC1 — identyfikatory starego formatu czytane bez przepisania", () => {
  it("legacy RDM-xxxxxxxx read without rewrite", async () => {
    const store = new InMemoryRedeemPartialStore()
    const legacy = {
      entitlement_id: "ent_legacy", idempotency_key: "legacy-1", redemption_id: "RDM-1A2B3C4D",
      amount_minor: 100, resulting_state: EntitlementInstanceState.REDEEMED_PARTIAL, remaining_after_minor: 0,
      kind: REDEMPTION_KIND_REDEMPTION, reverses_redemption_id: null, market_id: "bonbeauty",
      purchase_market_id: "bonbeauty", redemption_market_id: "bonbeauty", issued_gross_minor: 100, created_at: 1,
    } as any
    await store.withTransaction(async (tx) => { await tx.insertRedemption(legacy) })
    const read = await store.withTransaction((tx) => tx.findRedemptionByRedemptionId("RDM-1A2B3C4D"))
    expect(read?.redemption_id).toBe("RDM-1A2B3C4D")
    expect(store.listRedemptions()[0].redemption_id).toBe("RDM-1A2B3C4D")
  })
})

describe("Story 5.4 AC4 — kolizja redemption_id odmówiona z nazwanym powodem (in-memory mirror)", () => {
  it("ta sama wartość redemption_id dla innej trójki → RedemptionIdCollisionError", async () => {
    const store = new InMemoryRedeemPartialStore()
    const base = {
      entitlement_id: "ent_c", idempotency_key: "k1", redemption_id: "a".repeat(64), amount_minor: 1,
      resulting_state: EntitlementInstanceState.REDEEMED_PARTIAL, remaining_after_minor: 1, kind: REDEMPTION_KIND_REDEMPTION,
      reverses_redemption_id: null, market_id: "m", purchase_market_id: "m", redemption_market_id: "m", issued_gross_minor: 2, created_at: 1,
    } as any
    await store.withTransaction(async (tx) => { await tx.insertRedemption(base) })
    const err = await store.withTransaction((tx) => tx.insertRedemption({ ...base, idempotency_key: "k2" })).catch((e) => e)
    expect(err).toBeInstanceOf(RedemptionIdCollisionError)
    expect(err.reason).toBe(REDEMPTION_ID_COLLISION_REASON)
  })
})
