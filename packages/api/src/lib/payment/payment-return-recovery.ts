/** Story 6.1 r2: producent na rzeczywistym odczycie storefrontu, bez webhooka.
 * PI jest faktem PSP; event_id pozostaje NULL, nigdy nie udajemy webhooka.
 * Jedna populacja recovery, dedupe per PI w PG także dla producenta Path Y.
 */
import returnCopy from "./payment-return-copy.json"
import { randomUUID } from "node:crypto"
import { Modules } from "@medusajs/framework/utils"
import { NOTIFICATION_TEMPLATE_KEYS } from "@gp/messaging"
import { marketContextStorage, resolveRuntimeInstanceId } from "../market-context"
import { createMoneyPathBrakeReader } from "../money-path-brakes"
import { recordDeferredIssuanceTrace, readDeferredIssuanceTraceSlaSeconds } from "../recovery/deferred-issuance-trace"
import { PAYMENT_RETURN_STATE_TABLE, type BuyerMailDisposition } from "./payment-return-state-table"
import type { PspAuthorityReadQuery } from "../../api/middlewares/cart-completion-psp-authority"
import { CART_COMPLETE_LOCK_NAMESPACE, TRY_LOCK_SQL, UNLOCK_SQL } from "../../api/middlewares/cart-completion-psp-authority"
import { acquireFreshPgConnection } from "./stripe-payment-intent-transport"

export const RETURN_CONTENT_KEY = PAYMENT_RETURN_STATE_TABLE.charged_without_order.content_key
const SELECT_TRACE = `SELECT trace_id, buyer_mail FROM deferred_issuance_trace
  WHERE instance_id = $1 AND market_id = $2 AND payment_intent_id = $3`
const UPDATE_MAIL = `UPDATE deferred_issuance_trace SET buyer_mail = $1::jsonb
  WHERE trace_id = $2 AND instance_id = $3 AND market_id = $4`
const CLAIM_MAIL = `UPDATE deferred_issuance_trace
  SET buyer_mail = $1::jsonb || jsonb_build_object('claimed_at', statement_timestamp())
  WHERE trace_id = $2 AND instance_id = $3 AND market_id = $4
    AND (buyer_mail IS NULL OR buyer_mail->>'dispatch' = 'deferred'
      OR (buyer_mail->>'dispatch' = 'queued'
          AND (buyer_mail->>'claimed_at')::timestamptz < statement_timestamp() - interval '5 minutes'))
  RETURNING trace_id`

type Scope = { resolve(key: string): unknown }

/** Ta sama blokada co completion: recheck i producent nie wyprzedzają sagi. */
export async function withPaymentReturnRecoveryFence(scope: Scope, cartId: string, run: () => Promise<void>) {
  const handle = await acquireFreshPgConnection(scope)
  if (!handle) throw new Error("return_recovery_connection_unavailable")
  const key = `${CART_COMPLETE_LOCK_NAMESPACE}${cartId}`
  let locked = false
  try {
    locked = (await handle.client.query<{ locked: boolean }>(TRY_LOCK_SQL, [key])).rows[0]?.locked === true
    if (locked) await run()
  } finally {
    try { if (locked) await handle.client.query(UNLOCK_SQL, [key]) }
    finally { handle.release() }
  }
}

export async function ensurePaymentReturnRecovery(
  scope: Scope, read: PspAuthorityReadQuery,
  input: { cartId: string; marketId: string | null; intentIds: string[] }
): Promise<BuyerMailDisposition | null> {
  const instanceId = marketContextStorage.getStore()?.instance_id ?? resolveRuntimeInstanceId()
  if (!input.marketId || !instanceId) throw new Error("return_recovery_scope_missing")
  const marketId = input.marketId
  const client = { query: async <T = Record<string, unknown>>(sql: string, args: readonly unknown[] = []) => {
    const rows = await read(scope as never, sql, args as unknown[]) as T[]
    return { rows, rowCount: rows.length }
  } }
  const dispositions: BuyerMailDisposition[] = []
  for (const pi of new Set(input.intentIds)) {
    const identity = [instanceId, marketId, pi]
    // NOW(), czyli czas obserwacji w DB (nie czas zmyślonego eventu PSP).
    const sqlClient = { query: async <T = Record<string, unknown>>(sql: string, args: readonly unknown[] = []) =>
      client.query<T>(sql.replace('$12::timestamptz', 'COALESCE($12::timestamptz, statement_timestamp())') + ' RETURNING trace_id', args) }
    await recordDeferredIssuanceTrace(sqlClient, {
      trace_id: `${pi}#psp-observation`, stripe_event_id: null, payment_intent_id: pi,
      provenance_kind: "runtime_observed",
      provenance_source: "return-resolver-psp-observation", deferral_reason: "charged_without_order",
      instance_id: instanceId, market_id: marketId, psp_occurred_at: null,
      sla_seconds: readDeferredIssuanceTraceSlaSeconds(),
    })
    const trace = (await client.query<{ trace_id: string; buyer_mail: BuyerMailDisposition | null }>(SELECT_TRACE, identity)).rows[0]
    if (!trace) throw new Error("return_recovery_record_missing")
    if (trace.buyer_mail?.dispatch === "sent") { dispositions.push(trace.buyer_mail); continue }
    const claimToken = randomUUID()
    const disposition: BuyerMailDisposition = {
      row: "charged_without_order", content_key: RETURN_CONTENT_KEY, dispatch: "queued", reason: null,
    }
    const claim = await client.query(CLAIM_MAIL,
      [JSON.stringify({ ...disposition, claim_token: claimToken }), trace.trace_id, instanceId, marketId])
    if (claim.rows.length) {
      try {
        const brake = createMoneyPathBrakeReader({ raw: async (sql, args = []) => {
          // Helper hamulca korzysta ze składni Knex; odczyt ma ten sam hook RLS.
          let n = 0
          const rows = await read(scope as never, sql.replace(/\?/g, () => `$${++n}`), [...args])
          return { rows }
        } })
        if (!(await brake.isReleased(marketId, "fr_9_delivery_idempotency"))) {
          disposition.dispatch = "deferred"; disposition.reason = "money_path_brake_engaged"
        } else {
          const buyer = (await client.query<{ email: string; locale: string }>(
            `SELECT email, COALESCE(metadata->>'purchase_locale', 'pl') AS locale
             FROM cart WHERE id = $1 AND deleted_at IS NULL`, [input.cartId])).rows[0]
          if (!buyer?.email) throw new Error("buyer_email_unavailable")
          if (!["pl", "en", "ua", "de"].includes(buyer.locale)) throw new Error("buyer_locale_unsupported")
          type Notification = { id?: string; status?: string; external_id?: string }
          const notification = scope.resolve(Modules.NOTIFICATION) as {
            createNotifications(data: unknown): Promise<Notification | undefined>
            listNotifications?(filter: unknown): Promise<Notification[]>
          }
          const key = `payment-return:${instanceId}:${marketId}:${pi}`
          let result = (await notification.listNotifications?.({ idempotency_key: key }))?.[0]
          if (result?.status !== "success") result = await notification.createNotifications({
            // Medusa retryuje istniejący failure przez UPDATE. Zachowanie jego
            // ID zapobiega aktualizacji nowego, nieistniejącego noti_*.
            ...(result?.id ? { id: result.id } : {}),
            to: buyer.email, channel: "email", template: NOTIFICATION_TEMPLATE_KEYS.RETURN_ROW_CHARGED_WITHOUT_ORDER, idempotency_key: key,
            data: { template_key: NOTIFICATION_TEMPLATE_KEYS.RETURN_ROW_CHARGED_WITHOUT_ORDER, content_key: RETURN_CONTENT_KEY,
              market_id: marketId, locale: buyer.locale, flow_id: RETURN_CONTENT_KEY,
              consent_basis: "transactional_critical", idempotency_key: key,
              ...returnCopy[buyer.locale as keyof typeof returnCopy] },
          })
          // Medusa przy ponowieniu istniejącej notyfikacji zwraca undefined;
          // wynik odczytujemy wtedy z jej trwałego wiersza.
          result ??= (await notification.listNotifications?.({ idempotency_key: key }))?.[0]
          if (result?.status === "success" && result.external_id) disposition.dispatch = "sent"
          else if (result?.status !== "pending") throw new Error("buyer_mail_provider_failed")
          // pending pozostaje queued; nigdy nie uznajemy samego ID notyfikacji za wysłanie.
        }
      } catch {
        disposition.dispatch = "deferred"; disposition.reason = "buyer_mail_delivery_unavailable"
      }
      // Queued zachowuje timestamp/token zajęcia: po awarii albo pending
      // następny odczyt może odzyskać lease i odczytać ledger notyfikacji.
      if (disposition.dispatch !== "queued") {
        await client.query(UPDATE_MAIL + " AND buyer_mail->>'claim_token' = $5",
          [JSON.stringify(disposition), trace.trace_id, instanceId, marketId, claimToken])
      }
    }
    const persisted = (await client.query<{ buyer_mail: BuyerMailDisposition }>(SELECT_TRACE, identity)).rows[0]?.buyer_mail
    if (!persisted) throw new Error("buyer_mail_disposition_missing")
    dispositions.push(persisted)
  }
  // Wiele PI: tylko komplet sent pozwala stronie powiedzieć „wysłaliśmy”.
  return dispositions.find(d => d.dispatch === "deferred") ?? dispositions.find(d => d.dispatch === "queued") ?? dispositions[0] ?? null
}
