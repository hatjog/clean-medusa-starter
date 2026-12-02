/**
 * v1.17.0 Story 5.5 (FR-15 T2, AD-66, ADR-264, DW-15-328) — atrybucja realizacji
 * do osoby przy ODCZYCIE.
 *
 * Wiersz `voucher_redemption` niesie wyłącznie identyfikatory (`actor_member_id`,
 * `actor_seller_id`). Nazwa wyświetlana `member` jest rozwiązywana TUTAJ i tylko
 * wtedy, gdy `actor_seller_id` WIERSZA == `seller_id` sesji (KU-66.2, KU-66.6) —
 * nigdy po samym nagłówku `x-seller-id`, bo sesja innego sprzedawcy z pasującym
 * nagłówkiem nie zmienia sprzedawcy wiersza. W pozostałych przypadkach wraca
 * identyfikator zanonimizowany (skrót, nieodwracalny). E-mail osoby i „stanowisko”
 * nie są nigdy zwracane (AA-9, §16 D-21).
 */
import { createHash } from "node:crypto"

export type RedemptionActorRow = {
  actor_member_id: string | null
  actor_seller_id: string | null
}

export type RedemptionActorDisplay =
  | { kind: "member"; display_name: string }
  | { kind: "anonymized"; anonymized_id: string }

export type MemberNameLookup = (
  memberId: string,
) => Promise<{ first_name?: string | null; last_name?: string | null } | null>

export function anonymizeMemberId(memberId: string): string {
  return `osoba-${createHash("sha256").update(memberId).digest("hex").slice(0, 8)}`
}

export async function resolveRedemptionActorDisplay(
  row: RedemptionActorRow | null,
  sessionSellerId: string,
  lookupMemberName: MemberNameLookup,
): Promise<RedemptionActorDisplay | null> {
  if (!row || !row.actor_member_id) return null
  const anonymized: RedemptionActorDisplay = {
    kind: "anonymized",
    anonymized_id: anonymizeMemberId(row.actor_member_id),
  }
  if (!row.actor_seller_id || row.actor_seller_id !== sessionSellerId) return anonymized
  const member = await lookupMemberName(row.actor_member_id)
  const name = [member?.first_name, member?.last_name]
    .filter((p): p is string => typeof p === "string" && p.trim().length > 0)
    .map((p) => p.trim())
    .join(" ")
  return name ? { kind: "member", display_name: name } : anonymized
}
