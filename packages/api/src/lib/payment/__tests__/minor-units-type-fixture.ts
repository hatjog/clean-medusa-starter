/**
 * v1.17.0 Story 5.1 AC3 (KU-63.3, ADR-263) — fixture `tsc`: surowy `number`
 * przekazany do funkcji snapshotu kwoty daje błąd typu. Każda linia
 * `@ts-expect-error` MUSI zawierać błąd — gdyby typ `MinorUnits` przestał
 * być markowany, `pnpm typecheck` zgłosi „Unused '@ts-expect-error'”.
 * Plik nie jest testem jest (brak `.test.`/`.spec.`) — sprawdza go `tsc`.
 */
import { fromPgNumeric, minorUnits, type MinorUnits } from "../numeric-minor"
import { voucherAmountSnapshotFields } from "../../../workflows/entitlements/issue-entitlement"
import { buildEntitlementIssuedEvent } from "../../../workflows/payment/stripe-payment-audit"

const paymentIntentAmount = 42000

// @ts-expect-error KU-63.3: surowy number (kwota PI) nie jest MinorUnits
voucherAmountSnapshotFields(paymentIntentAmount)

// @ts-expect-error KU-63.3: wynik arytmetyki na MinorUnits to zwykły number
voucherAmountSnapshotFields(fromPgNumeric("420.00") * 1)

// @ts-expect-error KU-63.3: rzut z literału liczbowego nie omija marki
const forged: MinorUnits = 420

const issued = { entitlement_id: "ent_fixture", idempotent: false, claim_token: "t" }
const payload = { order_id: "order_fixture", amount_minor: paymentIntentAmount }

// @ts-expect-error KU-63.3: koperta entitlement_issued.v1 nie przyjmie kwoty PI (number)
buildEntitlementIssuedEvent(issued, payload.amount_minor, payload, new Date(0))

// Kontrola dodatnia: kwota z modułu granicy przechodzi.
voucherAmountSnapshotFields(fromPgNumeric("420.00"))
voucherAmountSnapshotFields(minorUnits(420))
buildEntitlementIssuedEvent(issued, minorUnits(420), payload, new Date(0))

export { forged }

import { generateVoucherPosting, type VoucherPostingInput } from "../../../modules/voucher/posting-profile"

declare const posting: VoucherPostingInput
// @ts-expect-error KU-63.3: prawdziwy posting odmawia surowej kwoty number
generateVoucherPosting({ ...posting, net_minor: paymentIntentAmount })
generateVoucherPosting({ ...posting, net_minor: fromPgNumeric("420.00") })

import { snapshotPolicy } from "../../../modules/voucher/models/entitlement"
// @ts-expect-error KU-63.3: rzeczywisty snapshot odmawia surowej kwoty number
snapshotPolicy({ amount_minor: paymentIntentAmount })
snapshotPolicy({ amount_minor: fromPgNumeric("420.00") })
