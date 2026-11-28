/**
 * payment-return-state-table.ts — v1.17.0 Story 6.1 (FR-16 T1, AD-67, AA-10, DW-15-390).
 *
 * Backend mirror of the storefront closed return-state table
 * (`GP/storefront/src/lib/checkout/payment-return-state.ts`,
 * `PAYMENT_RETURN_STATE_TABLE`). The buyer mail reads the SAME row content key
 * as the return page (AA-10). Parity of rows, content keys and channels is
 * enforced by the `closed-state-tables-parity` gate
 * (`_grow/tools/validate_closed_state_tables_parity.py`).
 *
 * Mail dispatch (AA-10): the page reads the dispatch row state
 * (`queued`/`sent`/`deferred`) or declares nothing. No buyer-mail sender for
 * `charged_without_order` is wired yet, so the honest dispatch state is
 * `deferred` with a named reason — never `sent`.
 */
import type { PaymentChargeFact } from "./payment-charge-fact"

export const PAYMENT_RETURN_ROWS = [
  "success",
  "not_charged",
  "charged_without_order",
  "unfinished",
  "never_started",
] as const

export type PaymentReturnRow = (typeof PAYMENT_RETURN_ROWS)[number]

export type PaymentReturnChannel = "screen" | "confirmation_mail" | "buyer_mail"

export type PaymentReturnBackendRow = {
  /** Content key in the storefront `payment_status` namespace — shared by page and mail. */
  content_key: string
  channels: readonly PaymentReturnChannel[]
  /** Recovery population (AD-71) that carries this row for `gp recovery read`, if any. */
  recovery_population: "deferred_issuance_trace" | null
}

export const PAYMENT_RETURN_STATE_TABLE: Record<PaymentReturnRow, PaymentReturnBackendRow> = {
  success: { content_key: "return_row_success", channels: ["screen", "confirmation_mail"], recovery_population: null },
  not_charged: { content_key: "return_row_not_charged", channels: ["screen"], recovery_population: null },
  charged_without_order: {
    content_key: "return_row_charged_without_order",
    channels: ["screen", "buyer_mail"],
    // Path Y (Story 4.4) records `deferred_issuance_trace/awaiting_order` with
    // `deferral_reason = webhook_before_order` for a succeeded PI without order.
    recovery_population: "deferred_issuance_trace",
  },
  unfinished: { content_key: "return_row_unfinished", channels: ["screen"], recovery_population: null },
  never_started: { content_key: "return_row_never_started", channels: ["screen"], recovery_population: null },
}

export type BuyerMailDispatchState = "queued" | "sent" | "deferred"

export const BUYER_MAIL_NOT_WIRED_REASON = "buyer_mail_sender_not_wired" as const

export type BuyerMailDisposition = {
  row: PaymentReturnRow
  /** The same content key as the page row (AA-10, KU-67.5). */
  content_key: string
  dispatch: BuyerMailDispatchState
  reason: typeof BUYER_MAIL_NOT_WIRED_REASON
}

/**
 * Row known to the backend from the charge read: charged money and no order
 * ⇒ `charged_without_order`. Other rows depend on storefront-side facts
 * (lifecycle, 3DS outcome) and are not decided here.
 */
export function backendReturnRow(charge: PaymentChargeFact, orderExists: boolean): PaymentReturnRow | null {
  if (charge === "charged") return orderExists ? "success" : "charged_without_order"
  return null
}

export function buyerMailDispositionFor(row: PaymentReturnRow | null): BuyerMailDisposition | null {
  if (!row || !PAYMENT_RETURN_STATE_TABLE[row].channels.includes("buyer_mail")) return null
  return {
    row,
    content_key: PAYMENT_RETURN_STATE_TABLE[row].content_key,
    dispatch: "deferred",
    reason: BUYER_MAIL_NOT_WIRED_REASON,
  }
}
