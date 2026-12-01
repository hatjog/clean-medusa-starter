/**
 * v1.17.0 Story 5.4 (FR-14 T2, AD-65, ADR-257 pkt 4, DW-15-111) — JEDYNY
 * generator `redemption_id` toru pieniądza.
 *
 * `redemption_id` jest digestem sha256 (hex, pełne 64 znaki = 256 bitów, a więc
 * ≥ 128 bitów wymaganych przez AD-65) nad preimage złożonym z członów
 * deterministycznych. Preimage NIE jest identyfikatorem i nie jest nigdzie
 * przechowywany jako id.
 *
 * Wcześniej istniały dwa lokalne generatory z prefiksem `RDM-` i obciętym
 * digestem (8 hex = 32 bity w `redeem-entitlement.ts`, 12 hex = 48 bitów
 * w `redeem-partial-entitlement.ts`) — przy ruchu produkcyjnym kolidowały
 * w przestrzeni urodzinowej. Identyfikatory starego formatu (`RDM-` + 8/12 hex)
 * pozostałe po reloadzie są czytane bez przepisania (kształt nie jest walidowany
 * przy odczycie; korekta po `redemption_id` należy do Story 5.6).
 *
 * Bramki: `money-path-pg-profile/redemption-id-entropy` (długość/alfabet,
 * KU-65.1) i `money-path-symbol-inventory/redemption-id-single-generator`
 * (zbiór generatorów = {ta funkcja}, KU-65.2).
 */
import { createHash } from "node:crypto"

/** Długość identyfikatora w znakach hex (64 = pełny sha256; minimum AD-65 to 32). */
export const REDEMPTION_ID_HEX_LENGTH = 64

/** Minimalna długość dopuszczona przez AD-65 (≥ 128 bitów). */
export const REDEMPTION_ID_MIN_HEX_LENGTH = 32

/** Kształt identyfikatora nowego formatu. */
export const REDEMPTION_ID_PATTERN = /^[0-9a-f]{64}$/

/** Separator członów preimage — znak spoza alfabetu kluczy idempotencji. */
const PREIMAGE_SEPARATOR = "‖"

/**
 * Digest `redemption_id` z członów preimage. Ta sama lista członów ⇒ ten sam
 * identyfikator (stabilny przy replay); różny człon ⇒ różny identyfikator.
 */
export function buildRedemptionDigest(preimageParts: readonly string[]): string {
  if (preimageParts.length === 0 || preimageParts.some((part) => typeof part !== "string" || part.length === 0)) {
    throw new Error("buildRedemptionDigest: preimage wymaga co najmniej jednego niepustego członu")
  }
  return createHash("sha256")
    .update(preimageParts.join(PREIMAGE_SEPARATOR))
    .digest("hex")
    .slice(0, REDEMPTION_ID_HEX_LENGTH)
}

/** Czy identyfikator ma kształt nowego formatu (digest ≥ 128 bitów). */
export function isDigestRedemptionId(value: string): boolean {
  return REDEMPTION_ID_PATTERN.test(value)
}
