/**
 * v1.17.0 Story 5.5 (AC4, AD-66, KU-66.2/KU-66.6) — resolver nazwy osoby-aktora.
 * Nazwa wyłącznie, gdy `actor_seller_id` WIERSZA == `seller_id` sesji; inaczej
 * identyfikator zanonimizowany. Lookup osoby NIE jest wołany dla cudzego wiersza.
 */
import { describe, expect, it, jest } from "@jest/globals"

import {
  anonymizeMemberId,
  resolveRedemptionActorDisplay,
  type MemberNameLookup,
} from "../redemption-actor-display"

const lookup = (): jest.Mock<MemberNameLookup> =>
  jest.fn<MemberNameLookup>(async () => ({ first_name: "Anna", last_name: "Kowalska" }))

describe("Story 5.5 — resolveRedemptionActorDisplay", () => {
  it("wiersz własnego sprzedawcy ⇒ nazwa wyświetlana member", async () => {
    const l = lookup()
    await expect(
      resolveRedemptionActorDisplay({ actor_member_id: "mem_a", actor_seller_id: "sel_1" }, "sel_1", l),
    ).resolves.toEqual({ kind: "member", display_name: "Anna Kowalska" })
  })

  it("KU-66.6: wiersz INNEGO sprzedawcy przy sesji z pasującym x-seller-id ⇒ zanonimizowany, bez lookupu", async () => {
    const l = lookup()
    // Sesja niesie `x-seller-id` = sel_1, ale WIERSZ należy do sel_2.
    const out = await resolveRedemptionActorDisplay(
      { actor_member_id: "mem_a", actor_seller_id: "sel_2" },
      "sel_1",
      l,
    )
    expect(out).toEqual({ kind: "anonymized", anonymized_id: anonymizeMemberId("mem_a") })
    expect(l).not.toHaveBeenCalled()
    expect(JSON.stringify(out)).not.toContain("mem_a")
  })

  it("KU-66.2: wiersz bez actor_seller_id ⇒ zanonimizowany (nigdy po samym nagłówku)", async () => {
    const l = lookup()
    const out = await resolveRedemptionActorDisplay(
      { actor_member_id: "mem_a", actor_seller_id: null },
      "sel_1",
      l,
    )
    expect(out?.kind).toBe("anonymized")
    expect(l).not.toHaveBeenCalled()
  })

  it("KU-66.5: wiersz zastany bez atrybucji ⇒ null", async () => {
    await expect(
      resolveRedemptionActorDisplay({ actor_member_id: null, actor_seller_id: null }, "sel_1", lookup()),
    ).resolves.toBeNull()
    await expect(resolveRedemptionActorDisplay(null, "sel_1", lookup())).resolves.toBeNull()
  })

  it("osoba bez imienia i nazwiska ⇒ zanonimizowany, nigdy e-mail", async () => {
    const l = jest.fn<MemberNameLookup>(async () => ({ first_name: " ", last_name: null }))
    const out = await resolveRedemptionActorDisplay(
      { actor_member_id: "mem_a", actor_seller_id: "sel_1" },
      "sel_1",
      l,
    )
    expect(out).toEqual({ kind: "anonymized", anonymized_id: anonymizeMemberId("mem_a") })
  })
})
