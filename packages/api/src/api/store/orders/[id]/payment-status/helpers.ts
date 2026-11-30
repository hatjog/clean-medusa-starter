import { getOrderDetailWorkflow } from "@medusajs/core-flows"
import { ContainerRegistrationKeys, MedusaError, Modules } from "@medusajs/framework/utils"
import type { MedusaRequest } from "@medusajs/framework/http"

import { marketContextStorage } from "../../../../../lib/market-context"
import { isWithinMarketScope } from "../../../../../lib/market-scope-guard"
import { assertOrderAccess, type OrderAccessProof } from "../../../../../lib/orders/guest-order-access"

export type OrderModuleLike = {
  retrieveOrder: (id: string, options?: Record<string, unknown>) => Promise<{
    id?: string
    customer_id?: string | null
    payment_status?: string | null
    status?: string | null
    created_at?: string | Date | null
    sales_channel_id?: string | null
  } | null>
}

export type RetrievedOrder = Awaited<ReturnType<OrderModuleLike["retrieveOrder"]>>

type KnexLike = {
  raw: (sql: string, bindings?: ReadonlyArray<unknown>) => Promise<{ rows?: unknown[] }>
}

export function resolveOrderModule(req: MedusaRequest): OrderModuleLike {
  return req.scope.resolve(Modules.ORDER) as OrderModuleLike
}

/**
 * v1.17.0 Story 6.3 (AD-67, DW-15-014, KU-67.2): koszyk multi-seller rodzi
 * po jednym zamówieniu NA SPRZEDAWCĘ, więc rozwinięcie koszyka jest ZBIOREM.
 * Do tej story zapytanie kończyło się `ORDER BY o.created_at DESC LIMIT 1`
 * i po cichu redukowało N zamówień order-setu do najnowszego — kupująca
 * z identyfikatorem koszyka widziała status jednego z dwóch zakupów.
 *
 * Zwracamy CAŁY zbiór (porządek rosnący, stabilny między odczytami — jak
 * mostek `completed-order`). Decyzję, co zrobić z N > 1, podejmuje
 * `retrieveOrderByStatusIdentifier` i jest nią JAWNA odmowa, nie wybór elementu.
 */
export async function resolveOrderIdsByCartId(
  req: MedusaRequest,
  cartId: string
): Promise<string[]> {
  const db = req.scope.resolve(ContainerRegistrationKeys.PG_CONNECTION) as KnexLike
  try {
    // Link koszyk→zamówienie mieszka w `order_cart`; tabela `order` NIE ma
    // kolumny `cart_id`.
    const result = await db.raw(
      `
        SELECT o.id
        FROM order_cart oc
        JOIN "order" o ON o.id = oc.order_id
        WHERE oc.cart_id = ?
          AND oc.deleted_at IS NULL
          AND o.deleted_at IS NULL
        ORDER BY o.created_at ASC, o.id ASC
      `,
      [cartId]
    )
    const ids = (result.rows ?? [])
      .map((row) => (row as Record<string, unknown> | undefined)?.id)
      .filter((id): id is string => typeof id === "string" && id.length > 0)
    return Array.from(new Set(ids))
  } catch {
    // Brak odczytu = brak rozwinięcia (trasa odpowie 401/404), nigdy zgadywanie.
    return []
  }
}

/**
 * v1.17.0 Story 6.3 (AD-67): identyfikator koszyka rozwija się w order-set
 * o liczności > 1. Status JEDNEGO zamówienia nie jest wtedy odpowiedzią na
 * pytanie o zakup — trasa ma odmówić JAWNIE (409 z listą zamówień po
 * sprawdzeniu dostępu do każdego), a nie wybrać element.
 */
export class OrderSetIdentifierError extends Error {
  readonly orderIds: string[]
  constructor(orderIds: string[]) {
    super(`Status identifier resolves to an order set of ${orderIds.length} orders`)
    this.name = "OrderSetIdentifierError"
    this.orderIds = [...orderIds]
  }
}

export function isOrderSetIdentifierError(err: unknown): err is OrderSetIdentifierError {
  return err instanceof OrderSetIdentifierError
}

type OrderDetailWorkflowLike = {
  run: (args: {
    input: { fields: string[]; order_id: string; filters?: Record<string, unknown> }
  }) => Promise<{ result?: Record<string, unknown> | null }>
}

/**
 * `payment_status` jest property WYLICZANYM z kolekcji płatności, a nie kolumną
 * zamówienia — i nie liczy go ani `orderModule.retrieveOrder(..., { select })`,
 * ani `query.graph` (oba oddają w tym polu `undefined`; graph zwraca same
 * `payment_collections`). Trasa mapowała więc opłacone zamówienie na
 * `pending_psp_confirmation` i zostawiała kupującą w nieskończonym pollingu
 * (w logu: `unknown Medusa payment_status: "undefined"`).
 *
 * Liczy go dopiero `getOrderDetailWorkflow` — ta sama droga, którą czyta core
 * `GET /store/orders/:id`, czyli to samo źródło, które widzi strona
 * potwierdzenia. Świadomie NIE wyprowadzamy statusu z `payment_collections`
 * samodzielnie: byłby to drugi, niezależnie dryfujący SSOT stanu finansowego.
 */
async function resolveComputedPaymentStatus(
  req: MedusaRequest,
  orderId: string,
  logger?: { warn?: (msg: string) => void }
): Promise<string | null> {
  try {
    const workflow = getOrderDetailWorkflow(req.scope) as unknown as OrderDetailWorkflowLike
    const { result } = await workflow.run({
      input: {
        fields: ["id", "payment_status"],
        order_id: orderId,
        filters: { is_draft_order: false },
      },
    })
    const status = (result as { payment_status?: unknown } | null)?.payment_status
    return typeof status === "string" ? status : null
  } catch (err) {
    // Świadoma degradacja: brak odczytu zostawia pole puste, a trasa wybiera
    // bezpieczny stan `pending`. Nigdy nie zgadujemy `paid`. Przyczyna MUSI
    // trafić do logu — inaczej systemowa awaria workflow jest nieodróżnialna
    // od „moduł nic nie zwrócił" i każde opłacone zamówienie cicho wisi.
    logger?.warn?.(`[payment-status] getOrderDetailWorkflow failed for ${orderId}: ${String(err)}`)
    return null
  }
}

/**
 * Wołane dopiero PO rozstrzygnięciu dostępu: workflow order-detail jest drogi,
 * a odpytywany jest w każdym cyklu pollingu. Żądanie bez uprawnień nie ma prawa
 * go uruchamiać — inaczej sam czas odpowiedzi staje się wyrocznią istnienia
 * zamówienia, mimo jednolitego kodu 401.
 */
export async function withComputedPaymentStatus(
  req: MedusaRequest,
  order: RetrievedOrder,
  logger?: { warn?: (msg: string) => void }
): Promise<RetrievedOrder> {
  if (!order || typeof order.payment_status === "string") {
    return order
  }
  const payment_status = await resolveComputedPaymentStatus(req, order.id ?? "", logger)
  return payment_status ? { ...order, payment_status } : order
}

/**
 * `retrieveOrder` RZUCA `MedusaError.NOT_FOUND` dla nieznanego id — nie zwraca
 * `null`. Bez tego opakowania fallback cart_id→order był martwy, a każdy URL
 * z identyfikatorem koszyka (return_url ze Stripe) kończył się 503
 * „awaria backendu" zamiast statusem albo uczciwym 401/404.
 */
async function retrieveOrderOrNull(
  orderModule: OrderModuleLike,
  id: string,
  options: Record<string, unknown>
): Promise<RetrievedOrder> {
  try {
    return await orderModule.retrieveOrder(id, options)
  } catch (err) {
    const type = (err as { type?: string } | null)?.type
    if (type === MedusaError.Types.NOT_FOUND || type === MedusaError.Types.INVALID_DATA) {
      return null
    }
    throw err
  }
}

export async function retrieveOrderByStatusIdentifier(
  req: MedusaRequest,
  orderModule: OrderModuleLike,
  statusIdentifier: string
): Promise<RetrievedOrder> {
  const options = {
    select: ["id", "customer_id", "payment_status", "status", "created_at", "sales_channel_id"],
  }
  const directOrder = await retrieveOrderOrNull(orderModule, statusIdentifier, options)
  if (directOrder) {
    return directOrder
  }

  const resolvedOrderIds = (await resolveOrderIdsByCartId(req, statusIdentifier)).filter(
    (id) => id !== statusIdentifier
  )
  if (resolvedOrderIds.length === 0) {
    return null
  }
  if (resolvedOrderIds.length > 1) {
    // Story 6.3 (KU-67.2): N > 1 to order-set — jawna odmowa, nie `[0]`.
    throw new OrderSetIdentifierError(resolvedOrderIds)
  }

  return retrieveOrderOrNull(orderModule, resolvedOrderIds[0], options)
}

export type OrderSetAccessDecision =
  | { granted: true; orderIds: string[] }
  | { granted: false; reason: "no_proof" | "not_owner" | "market_scope" }

/**
 * Story 6.3 (AD-67, DW-15-140): dostęp do CAŁEGO order-setu rozstrzygany przez
 * TEN SAM punkt decyzyjny (`assertOrderAccess`) dla KAŻDEGO zamówienia. Lista
 * zamówień trafia do odpowiedzi wyłącznie, gdy dostęp przyznano do wszystkich —
 * odmowa dla jednego to odmowa dla zbioru (nie częściowa lista).
 *
 * Runda fix 2 (checkpoint PO; decyzja PO 2026-08-01: odmowa 404 bez wyroczni
 * istnienia): po dostępie — TA SAMA kontrola rynku fail-closed
 * (`isWithinMarketScope`) co dla N=1, dla KAŻDEGO zamówienia zbioru. Host
 * innego rynku albo brak kontekstu rynku ⇒ `market_scope` ⇒ 404, ZANIM lista
 * `order_ids` trafi do odpowiedzi.
 */
export async function authorizeOrderSet(args: {
  req: MedusaRequest
  orderModule: OrderModuleLike
  orderIds: string[]
  customerId?: string | null
  proof?: OrderAccessProof | null
}): Promise<OrderSetAccessDecision> {
  const { req, orderModule, orderIds, customerId, proof } = args
  const options = { select: ["id", "customer_id", "sales_channel_id"] }
  const contextSalesChannelId = marketContextStorage.getStore()?.sales_channel_id
  for (const orderId of orderIds) {
    const order = await retrieveOrderOrNull(orderModule, orderId, options)
    if (!order) {
      return { granted: false, reason: customerId ? "not_owner" : "no_proof" }
    }
    const access = await assertOrderAccess({ req, order, orderId, customerId, proof })
    if (!access.granted) {
      return { granted: false, reason: access.reason }
    }
    if (!isWithinMarketScope(contextSalesChannelId, order.sales_channel_id)) {
      return { granted: false, reason: "market_scope" }
    }
  }
  return { granted: true, orderIds: [...orderIds] }
}

type OrderSetResponseLike = {
  status: (code: number) => { json: (body: unknown) => unknown }
}

/**
 * Story 6.3: wspólna odpowiedź tras post-payment (`payment-status`,
 * `entitlements`) na identyfikator koszyka rozwijający się w order-set.
 * Dostęp do zbioru → 409 `order_set_requires_order_id` z PEŁNĄ listą
 * zamówień (klient pyta per zamówienie); brak dostępu → ta sama odmowa
 * 401/404 co dla pojedynczego zamówienia (bez wyroczni istnienia zbioru).
 */
export async function respondOrderSetIdentifier(args: {
  req: MedusaRequest
  res: OrderSetResponseLike
  error: OrderSetIdentifierError
  orderModule: OrderModuleLike
  customerId?: string | null
  proof?: OrderAccessProof | null
  requestId: string
  scope: string
  logger?: { warn?: (msg: string) => void }
}): Promise<void> {
  const { req, res, error, orderModule, customerId, proof, requestId, scope, logger } = args
  const decision = await authorizeOrderSet({
    req,
    orderModule,
    orderIds: error.orderIds,
    customerId,
    proof,
  })
  if (!decision.granted) {
    logger?.warn?.(
      JSON.stringify({
        actor: customerId ? "customer" : "guest",
        scope,
        request_id: requestId,
        outcome: "order_set_access_denied",
        reason: decision.reason,
        timestamp: new Date().toISOString(),
      })
    )
    if (decision.reason === "no_proof") {
      res.status(401).json({
        type: "unauthorized",
        message: "Customer authentication required",
        request_id: requestId,
      })
    } else {
      res.status(404).json({ type: "not_found", message: "Order not found", request_id: requestId })
    }
    return
  }
  res.status(409).json({
    type: "order_set_requires_order_id",
    message: "Identifier resolves to an order set; query each order separately",
    order_ids: decision.orderIds,
    order_count: decision.orderIds.length,
    request_id: requestId,
  })
}
