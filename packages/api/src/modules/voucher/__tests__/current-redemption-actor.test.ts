/**
 * v1.17.0 Story 5.5 — runda fix 2, finding R-2. `getCurrentRedemptionActorForSeller`
 * zwraca aktora BIEŻĄCEJ realizacji: realizacja odwrócona wierszem `REVERSAL`
 * (`reverses_redemption_id`) nie jest bieżąca. Atrapa puli wykonuje regułę
 * wykluczenia WYŁĄCZNIE wtedy, gdy SQL produkcyjny ją niesie — usunięcie klauzuli
 * NOT EXISTS z zapytania zwraca aktora odwróconej realizacji i czerwieni test.
 * Runda r3 / R-7: atrapa używa redemption_id ze schematu migracji i odrzuca vr.id.
 */
import { describe, expect, it } from "@jest/globals"

import { VoucherService } from "../service"

type Row = {
  redemption_id: string
  kind: "REDEMPTION" | "REVERSAL"
  reverses_redemption_id: string | null
  actor_member_id: string | null
  actor_seller_id: string | null
  created_at: number
}

const EXCLUDES_REVERSED =
  /NOT EXISTS\s*\(\s*SELECT 1 FROM voucher_redemption rv\s+WHERE rv\.kind = 'REVERSAL'\s+AND rv\.reverses_redemption_id = vr\.redemption_id\s*\)/

function poolOver(rows: Row[]) {
  return {
    query: async (sql: string) => {
      if (/FROM voucher WHERE code/.test(sql)) return { rows: [{ seller_id: "sel_A" }] }
      // R-7: prawdziwy schemat ma redemption_id, nigdy vr.id.
      if (/\bvr\.id\b/.test(sql)) throw new Error("column vr.id does not exist")
      const reversed = new Set(rows.filter((r) => r.kind === "REVERSAL").map((r) => r.reverses_redemption_id))
      const candidates = rows
        .filter((r) => r.kind === "REDEMPTION")
        .filter((r) => !EXCLUDES_REVERSED.test(sql) || !reversed.has(r.redemption_id))
        .sort((a, b) => b.created_at - a.created_at)
      return {
        rows: candidates.slice(0, 1).map((r) => ({
          actor_member_id: r.actor_member_id,
          actor_seller_id: r.actor_seller_id,
        })),
      }
    },
  }
}

function call(rows: Row[]) {
  const self = { getPool: () => poolOver(rows) }
  return VoucherService.prototype.getCurrentRedemptionActorForSeller.call(self as never, "sel_A", "GP-1")
}

const redemptionA: Row = {
  redemption_id: "vr_A",
  kind: "REDEMPTION",
  reverses_redemption_id: null,
  actor_member_id: "mem_A",
  actor_seller_id: "sel_A",
  created_at: 1,
}

describe("Story 5.5 R-2 — aktor bieżącej, nieodwróconej realizacji", () => {
  it("realizacja odwrócona korektą ⇒ brak aktora (null)", async () => {
    const reversal: Row = {
      redemption_id: "vr_R",
      kind: "REVERSAL",
      reverses_redemption_id: "vr_A",
      actor_member_id: "mem_B",
      actor_seller_id: "sel_A",
      created_at: 2,
    }
    await expect(call([redemptionA, reversal])).resolves.toBeNull()
  })

  it("odwrócona A, potem nowa realizacja C ⇒ aktor C", async () => {
    const reversal: Row = { ...redemptionA, redemption_id: "vr_R", kind: "REVERSAL", reverses_redemption_id: "vr_A", created_at: 2 }
    const redemptionC: Row = { ...redemptionA, redemption_id: "vr_C", actor_member_id: "mem_C", created_at: 3 }
    await expect(call([redemptionA, reversal, redemptionC])).resolves.toEqual({
      actor_member_id: "mem_C",
      actor_seller_id: "sel_A",
    })
  })

  it("realizacja nieodwrócona ⇒ jej aktor", async () => {
    await expect(call([redemptionA])).resolves.toEqual({ actor_member_id: "mem_A", actor_seller_id: "sel_A" })
  })
})
