/**
 * entitlement-state-changed-instance-identity.unit.spec.ts — v1.16.0 Story 11.2 AC1
 * (NFR-3, AD-49, DW-15-183, DW-15-298 p.4).
 *
 * Każda ścieżka producenta `gp.entitlements.entitlement_state_changed.v1`
 * (oraz `entitlement_refund_applied`) MUSI wpisać do `scope.instance_id`
 * instancję runtime z autorytatywnego nośnika (`GP_INSTANCE_ID`), a entitlement
 * id trzymać we własnym polu (`payload.entitlement_id`). Brak nośnika = odmowa
 * emisji z nazwanym kodem — bez domyślki `gp`/`gp-dev` i bez odczytu z koperty.
 *
 * Kontrola mutantem: przywrócenie `instance_id: <entitlement id>` u któregokolwiek
 * producenta czerwieni asercję `scope.instance_id === RUNTIME` (entitlement id
 * w fixture jest celowo RÓŻNY od instancji). Zdjęcie `requireRuntimeInstanceId`
 * czerwieni przypadki „brak GP_INSTANCE_ID".
 */

import { handleStateOutboxSql, outboxEvents } from "../helpers/state-event-outbox-fake"
import { Modules } from "@medusajs/framework/utils"
import { marketContextStorage } from "../../lib/market-context"
import { installRlsPoolHook, _resetRlsPoolHook } from "../../lib/rls-pool-hook"
import { SystemMarketContextError, getSystemMarketContextDenials } from "../../lib/system-market-context"
import stripePaymentAuditSubscriber from "../../subscribers/stripe-payment-audit"
import * as stripeAudit from "../../workflows/payment/stripe-payment-audit"
import { failPaymentWorkflow } from "../../workflows/payment/fail-payment"

jest.mock("../../workflows/payment/fail-payment", () => ({ failPaymentWorkflow: jest.fn() }))

jest.mock("../../workflows/entitlements/issue-entitlement", () => {
  class MissingEntitlementProfileError extends Error {}
  class VoucherIssuanceBlockedError extends Error {
    reason = "test_blocked"
    line_item_id: string | null = null
  }
  return {
    __esModule: true,
    issueEntitlementsForAllLineItems: jest.fn(),
    compensateIssuedEntitlement: jest.fn(),
    revokeEntitlementsOnRefund: jest.fn(),
    MissingEntitlementProfileError,
    VoucherIssuanceBlockedError,
  }
})

jest.mock("../../workflows/entitlements/live-issue-from-payment-intent", () => ({
  __esModule: true,
  liveIssueEntitlementsPerLineWithinTx: jest.fn(),
}))

import { issueEntitlementsForAllLineItems } from "../../workflows/entitlements/issue-entitlement"
import { liveIssueEntitlementsPerLineWithinTx } from "../../workflows/entitlements/live-issue-from-payment-intent"
import onOrderPlacedStripeRetry, {
  FIND_DEFERRED_CAPTURES_SQL,
} from "../../subscribers/on-order-placed-stripe-retry"
import voucherLiveIssueSubscriber from "../../subscribers/voucher-live-issue"
import { StripePaymentAuditWorkflow } from "../../workflows/payment/stripe-payment-audit"
import { VoucherService } from "../../modules/voucher"
import { STRIPE_PATH_Y_WEBHOOK_PROVIDER } from "../../lib/payment/stripe-payment-intent-transport"
import {
  ENTITLEMENT_STATE_CHANGED_EVENT_TYPE,
  type TransitionEventEnvelope,
} from "../../modules/voucher/entitlement-transition-wiring"
import {
  RUNTIME_INSTANCE_UNCONFIGURED_ERROR_CODE,
  RuntimeInstanceIdentityError,
  requireRuntimeInstanceId,
} from "../../lib/runtime-instance-identity"

jest.mock("../../workflows/payment/stripe-payment-audit", () => {
  const actual = jest.requireActual("../../workflows/payment/stripe-payment-audit")
  return { ...actual, stripePaymentAuditWorkflow: jest.fn(actual.stripePaymentAuditWorkflow) }
})

const RUNTIME = "gp-bonbeauty-a"
const ENT = `ent_${"c".repeat(64)}`
const PREVIOUS = process.env.GP_INSTANCE_ID

beforeEach(() => {
  process.env.GP_INSTANCE_ID = RUNTIME
  ;(liveIssueEntitlementsPerLineWithinTx as jest.Mock).mockReset()
  ;(issueEntitlementsForAllLineItems as jest.Mock).mockReset()
})
afterAll(() => {
  if (PREVIOUS === undefined) delete process.env.GP_INSTANCE_ID
  else process.env.GP_INSTANCE_ID = PREVIOUS
})

function stateChanged(client: object): TransitionEventEnvelope[] {
  return outboxEvents(client)
    .filter((event) => event.event_type === ENTITLEMENT_STATE_CHANGED_EVENT_TYPE)
    .map((event) => event as unknown as TransitionEventEnvelope)
}

function expectRuntimeIdentity(events: TransitionEventEnvelope[]): void {
  expect(events.length).toBeGreaterThan(0)
  for (const event of events) {
    expect(event.scope.instance_id).toBe(RUNTIME)
    expect(event.scope.instance_id).not.toBe(ENT)
    expect(event.payload.entitlement_id).toBe(ENT)
  }
}

function makeContainer(client: { query: jest.Mock; release: jest.Mock }) {
  const logger = { info: jest.fn(), warn: jest.fn(), error: jest.fn() }
  const eventBus = { emit: jest.fn().mockResolvedValue(undefined) }
  const container = {
    logger,
    resolve: (key: string) => {
      if (key === "__pg_connection__") return { connect: async () => client }
      if (key === "logger") return logger
      if (key === Modules.EVENT_BUS) return eventBus
      throw new Error(`unexpected resolve(${key})`)
    },
  }
  return { container, client, logger, eventBus }
}

function genericClient(rows: unknown[] = []) {
  const client = {
    query: jest.fn(async (sql: string, values: unknown[] = []) => {
      const outbox = handleStateOutboxSql(client, sql, values)
      if (outbox) return outbox
      if (sql === FIND_DEFERRED_CAPTURES_SQL) return { rows, rowCount: rows.length }
      if (sql.includes("SET state = 'ACTIVE'")) return { rows: [{ id: values[0] }], rowCount: 1 }
      if (sql.includes("INSERT INTO webhook_event_processed")) return { rows: [], rowCount: 1 }
      // Story 3.4 (DW-15-318): trasa natywna rezerwuje jednostkę we wspólnej barierze skutku.
      if (sql.includes("INSERT INTO owed_unit_effect_barrier")) return { rows: [], rowCount: 1 }
      return { rows: [], rowCount: 0 }
    }),
    release: jest.fn(),
  }
  return client
}

describe("Story 11.2 AC1 — źródło instancji producenta", () => {
  it("requireRuntimeInstanceId zwraca GP_INSTANCE_ID, a bez niego odmawia z nazwanym kodem", () => {
    expect(requireRuntimeInstanceId("t")).toBe(RUNTIME)
    delete process.env.GP_INSTANCE_ID
    let caught: unknown
    try {
      requireRuntimeInstanceId("t")
    } catch (err) {
      caught = err
    }
    expect(caught).toBeInstanceOf(RuntimeInstanceIdentityError)
    expect((caught as RuntimeInstanceIdentityError).error_code).toBe(
      RUNTIME_INSTANCE_UNCONFIGURED_ERROR_CODE
    )
    // Bez domyślki: wartość spoza kształtu też jest odmową, nie „gp".
    expect(() => requireRuntimeInstanceId("t", "  ")).toThrow(RuntimeInstanceIdentityError)
    expect(() => requireRuntimeInstanceId("t", "gp dev")).toThrow(RuntimeInstanceIdentityError)
  })
})

describe("Story 11.2 AC1 — voucher-live-issue (geneza ISSUED Path Y live)", () => {
  const envelope = {
    event_type: "gp.stripe.payment_intent_succeeded.v1",
    // Koperta wejściowa niesie INNĄ wartość — producent nie może jej przepisać.
    scope: { instance_id: "gp-from-envelope", market_id: "bonbeauty" },
    payload: {
      payment_intent_id: "pi_1",
      order_id: "order_1",
      currency: "PLN",
      amount_minor: 25000,
      psp_occurred_at: "2026-11-14T10:00:00.000Z",
    },
  }

  it("scope.instance_id = GP_INSTANCE_ID, entitlement id w payload.entitlement_id", async () => {
    ;(liveIssueEntitlementsPerLineWithinTx as jest.Mock).mockResolvedValueOnce({
      event_processed: true,
      issued: [{ entitlement_id: ENT, entitlement_dedupe_key: "c".repeat(64), created: true }],
      line_outcomes: [],
      failed_lines: [],
    })
    const h = makeContainer(genericClient())
    await voucherLiveIssueSubscriber({
      event: { name: "gp.stripe.payment_intent_succeeded.v1", data: envelope },
      container: h.container,
    } as never)
    const events = stateChanged(h.client)
    expectRuntimeIdentity(events)
    expect(h.eventBus.emit).not.toHaveBeenCalled()
    expect(events[0].payload.to_state).toBe("ISSUED")
  })

  it("brak GP_INSTANCE_ID = odmowa PRZED tx: zero issue, zero emisji", async () => {
    delete process.env.GP_INSTANCE_ID
    const h = makeContainer(genericClient())
    await expect(
      voucherLiveIssueSubscriber({
        event: { name: "gp.stripe.payment_intent_succeeded.v1", data: envelope },
        container: h.container,
      } as never)
    ).rejects.toBeInstanceOf(RuntimeInstanceIdentityError)
    expect(liveIssueEntitlementsPerLineWithinTx).not.toHaveBeenCalled()
    expect(h.eventBus.emit).not.toHaveBeenCalled()
  })
})

describe("Story 11.2 AC1 — on-order-placed-stripe-retry (genesis Path Y + odzysk captured)", () => {
  const pathYRow = {
    event_id: "evt_1#deferred-issuance",
    provider: STRIPE_PATH_Y_WEBHOOK_PROVIDER,
    market_id: "bonbeauty",
    envelope: {
      entitlement_issue_deferred_reason: "webhook_before_order",
      psp_occurred_at: "2026-11-14T10:00:00.000Z",
    },
    amount: 25000,
    currency_code: "pln",
    payment_id: "pay_1",
    payment_intent_id: "pi_1",
  }

  it("Path Y: ISSUED i ACTIVE niosą instancję runtime, nie entitlement id (DW-15-298 p.4)", async () => {
    ;(liveIssueEntitlementsPerLineWithinTx as jest.Mock).mockResolvedValueOnce({
      event_processed: true,
      issued: [{ entitlement_id: ENT, entitlement_dedupe_key: "c".repeat(64), created: true }],
      line_outcomes: [],
      failed_lines: [],
    })
    const h = makeContainer(genericClient([pathYRow]))
    await (onOrderPlacedStripeRetry as unknown as (a: unknown) => Promise<void>)({
      event: { data: { id: "order_1" } },
      container: h.container,
    })
    const events = stateChanged(h.client)
    expect(events.map((e) => e.payload.to_state)).toEqual(["ISSUED", "ACTIVE"])
    expectRuntimeIdentity(events)
    expect(h.eventBus.emit).not.toHaveBeenCalled()
  })

  it("odzysk captured (stripe): geneza ACTIVE niesie instancję runtime", async () => {
    ;(issueEntitlementsForAllLineItems as jest.Mock).mockResolvedValueOnce({
      results: [{ entitlement_id: ENT, idempotent: false }],
    })
    const h = makeContainer(genericClient([{ ...pathYRow, provider: "stripe" }]))
    await (onOrderPlacedStripeRetry as unknown as (a: unknown) => Promise<void>)({
      event: { data: { id: "order_1" } },
      container: h.container,
    })
    expectRuntimeIdentity(stateChanged(h.client))
    expect(h.eventBus.emit).not.toHaveBeenCalled()
  })

  it("odzysk captured bez GP_INSTANCE_ID: nazwana odmowa PRZED wystawieniem, wiersz nierozwiązany, zero eventów", async () => {
    delete process.env.GP_INSTANCE_ID
    ;(issueEntitlementsForAllLineItems as jest.Mock).mockResolvedValueOnce({
      results: [{ entitlement_id: ENT, idempotent: false }],
    })
    const client = genericClient([{ ...pathYRow, provider: "stripe" }])
    const h = makeContainer(client)
    await (onOrderPlacedStripeRetry as unknown as (a: unknown) => Promise<void>)({
      event: { data: { id: "order_1" } },
      container: h.container,
    })
    expect(stateChanged(h.client)).toHaveLength(0)
    // Review R-5: kontrola PRZED wystawieniem — zero uprawnień, zero
    // `markDeferredResolved`, a transakcja paczki dochodzi do COMMIT (klasa
    // obsłużona w pętli wierszy, nie wywrotka całej paczki).
    expect(issueEntitlementsForAllLineItems).not.toHaveBeenCalled()
    const sqls = (client.query.mock.calls as Array<[string]>).map(([sql]) => sql)
    expect(sqls.some((sql) => /UPDATE\s+webhook_event_processed/i.test(sql))).toBe(false)
    expect(sqls).toContain("COMMIT")
    expect(sqls).not.toContain("ROLLBACK")
    expect(h.logger.error).toHaveBeenCalledWith(
      expect.stringContaining("RuntimeInstanceIdentityError")
    )
    expect(h.logger.error).toHaveBeenCalledWith(
      expect.stringContaining(RUNTIME_INSTANCE_UNCONFIGURED_ERROR_CODE)
    )
  })
})

describe("Story 11.2 AC1 — stripe-payment-audit (captured instant-issue)", () => {
  // Kontrole samego producenta i konfliktów scope nie zastępują kontraktu
  // wejścia subscribera AD-53, mierzonego osobno poniżej bez ręcznego ALS.
  function payload() {
    return {
      event_id: "evt_cap_1",
      request_id: "req_1",
      payment_intent_id: "pi_cap_1",
      payment_id: "pay_cap_1",
      order_id: "ord_cap_1",
      market_id: "bonbeauty",
      payment_method_type: "card",
      processing_country: "PL",
      amount_minor: 19900,
      currency: "PLN",
      entitlement_profile: {
        profile_id: "voucher-kwotowy-365d",
        entitlement_type: "VOUCHER_AMOUNT",
        policy: { validity_days: 365 },
        currency: "PLN",
        amount_minor: 19900,
      },
    }
  }

  function workflow() {
    const client = genericClient()
    const eventBus = { emit: jest.fn().mockResolvedValue(undefined) }
    const logger = { info: jest.fn(), warn: jest.fn(), error: jest.fn() }
    const connect = jest.fn(async () => {
      expect(marketContextStorage.getStore()).toMatchObject({ market_id: "bonbeauty", instance_id: process.env.GP_INSTANCE_ID })
      return client
    })
    const wf = new StripePaymentAuditWorkflow({ connect } as never, eventBus, logger)
    return { wf, eventBus, connect, client }
  }

  it("geneza ACTIVE: scope.instance_id = GP_INSTANCE_ID", async () => {
    ;(issueEntitlementsForAllLineItems as jest.Mock).mockResolvedValueOnce({
      results: [{ entitlement_id: ENT, idempotent: false }],
    })
    const { wf, eventBus, client } = workflow()
    await wf.process("payment.captured", payload() as never)
    expectRuntimeIdentity(stateChanged(client))
    expect(eventBus.emit).not.toHaveBeenCalled()
  })

  it("brak GP_INSTANCE_ID: transakcja odrzucona, zero emisji", async () => {
    delete process.env.GP_INSTANCE_ID
    ;(issueEntitlementsForAllLineItems as jest.Mock).mockResolvedValueOnce({
      results: [{ entitlement_id: ENT, idempotent: false }],
    })
    const { wf, eventBus, connect, client } = workflow()
    await expect(wf.process("payment.captured", payload() as never)).rejects.toBeInstanceOf(
      RuntimeInstanceIdentityError
    )
    expect(stateChanged(client)).toHaveLength(0)
    // Review R-5: odmowa PRZED transakcją — brak połączenia, brak wiersza
    // dedupe i brak wystawienia uprawnień (fail-closed zanim cokolwiek się zapisze).
    expect(connect).not.toHaveBeenCalled()
    expect(client.query).not.toHaveBeenCalled()
    expect(issueEntitlementsForAllLineItems).not.toHaveBeenCalled()
  })

  it("captured bez order_id z GP_INSTANCE_ID=gp-test zapisuje audit i payment_paid, bez wystawienia", async () => {
    process.env.GP_INSTANCE_ID = "gp-test"
    const { wf, connect, client, eventBus } = workflow()
    await wf.process("payment.captured", { ...payload(), order_id: undefined } as never)
    expect(connect).toHaveBeenCalledTimes(1)
    expect(client.query.mock.calls.some(([sql]) => sql.includes("INSERT INTO webhook_event_processed"))).toBe(true)
    expect(outboxEvents(client)).toContainEqual(expect.objectContaining({
      event_type: "gp.payments.payment_paid.v1", scope: expect.objectContaining({ instance_id: "gp-test", market_id: "bonbeauty" }),
    }))
    expect(issueEntitlementsForAllLineItems).not.toHaveBeenCalled()
    expect(eventBus.emit).not.toHaveBeenCalled()
  })

  it("brak GP_INSTANCE_ID także bez order_id: nazwana odmowa przed acquire i zero trwałych zdarzeń", async () => {
    delete process.env.GP_INSTANCE_ID
    const { wf, connect, client, eventBus } = workflow()
    const noOrder = { ...payload(), order_id: undefined }
    // AD-53 / Story 4.3 R-0: payment envelopes also require runtime identity.
    await expect(wf.process("payment.captured", noOrder as never)).rejects.toBeInstanceOf(RuntimeInstanceIdentityError)
    expect(connect).not.toHaveBeenCalled()
    expect(client.query).not.toHaveBeenCalled()
    expect(outboxEvents(client)).toEqual([])
    expect(eventBus.emit).not.toHaveBeenCalled()
  })

  it("conflicting producer and ambient instances refuse before acquire", async () => {
    const { wf, connect } = workflow()
    await marketContextStorage.run({ market_id: "bonbeauty", instance_id: "another-runtime" }, async () => {
      await expect(wf.process("payment.captured", payload())).rejects.toMatchObject({
        error_code: "GP_WORKFLOW_MARKET_CONTEXT_DENIED",
      })
    })
    expect(connect).not.toHaveBeenCalled()
  })

  it("ambient RLS instance does not replace the envelope producer identity", async () => {
    delete process.env.GP_INSTANCE_ID
    const { wf, connect } = workflow()
    await marketContextStorage.run({ market_id: "bonbeauty", instance_id: RUNTIME }, async () => {
      await expect(wf.process("payment.captured", payload())).rejects.toBeInstanceOf(RuntimeInstanceIdentityError)
    })
    expect(connect).not.toHaveBeenCalled()
  })

  it.each(stripeAudit.STRIPE_PAYMENT_EVENTS)("%s bez instancji producenta odmawia przed acquire także przy ambient RLS", async (eventType) => {
    delete process.env.GP_INSTANCE_ID
    const { wf, connect } = workflow()
    await marketContextStorage.run({ market_id: "bonbeauty", instance_id: RUNTIME }, async () => {
      await expect(wf.process(eventType, { ...payload(), order_id: undefined, failure_code: "declined" })).rejects.toBeInstanceOf(RuntimeInstanceIdentityError)
    })
    expect(connect).not.toHaveBeenCalled()
  })

  // Decyzja PO 2026-11-29, pkt 40: AD-53 nadpisuje 11.2 AC1.
  // Worker bez instancji odmawia na rzeczywistym wejściu subscribera,
  // również dla captured bez order_id. Żaden test nie nadaje tu ALS ręcznie.
  function subscriberFixture() {
    const client = genericClient()
    const eventBus = { emit: jest.fn().mockResolvedValue(undefined) }
    const logger = { info: jest.fn(), warn: jest.fn(), error: jest.fn() }
    const scopes: unknown[] = []
    let role: string | undefined
    let market: unknown
    let instance: unknown
    const acquire = jest.fn(async () => {
      scopes.push(marketContextStorage.getStore())
      return client
    })
    const db = {
      client: { acquireConnection: acquire, releaseConnection: jest.fn(async (_connection?: unknown) => undefined) },
      raw: jest.fn(async (sql: string, values: readonly unknown[] = []) => {
        const connection = await db.client.acquireConnection()
        try { return await connection.query(sql, [...values]) }
        finally { await db.client.releaseConnection(connection) }
      }),
      transaction: jest.fn(async (work: (trx: {
        raw: (sql: string, values?: readonly unknown[]) => Promise<{ rows: unknown[]; rowCount?: number }>
      }) => Promise<unknown>) => {
        const connection = await db.client.acquireConnection()
        try {
          await connection.query("BEGIN")
          const result = await work({ raw: async (sql, values = []) => connection.query(sql, [...values]) })
          await connection.query("COMMIT")
          return result
        } catch (err) {
          await connection.query("ROLLBACK")
          throw err
        } finally { await db.client.releaseConnection(connection) }
      }),
    }
    client.query.mockImplementation(async (sql: string, values: unknown[] = []) => {
      if (sql === "SET ROLE medusa_store") role = "medusa_store"
      if (sql.includes("set_config('app.gp_market_id'")) market = values[0]
      if (sql.includes("set_config('app.gp_instance_id'")) instance = values[0]
      if (sql === "RESET ROLE") role = undefined
      if (sql === "RESET app.gp_market_id") market = undefined
      if (sql === "RESET app.gp_instance_id") instance = undefined
      if (/^(BEGIN|COMMIT)|FROM payment p|INSERT INTO (webhook_event_processed|domain_event_outbox)|UPDATE webhook_event_processed/.test(sql)) {
        // Każdy odczyt i zapis, w tym pierwszy BEGIN/hydratacja, dopiero po
        // ustawieniu roli i OBU zmiennych sesji przez rzeczywisty hook.
        expect({ role, market, instance }).toEqual({ role: "medusa_store", market: "bonbeauty", instance: "gp-test" })
      }
      const outbox = handleStateOutboxSql(client, sql, values)
      if (outbox) return outbox
      if (sql.includes("FROM payment p")) return { rows: [{
        payment_id: "pay_cap_1", amount_minor: 19900, currency_code: "pln",
        payment_data: { id: "pi_cap_1", payment_method_type: "card", processing_country: "PL" },
        order_id: null, order_metadata: null, payment_metadata: { market_id: "bonbeauty" },
      }], rowCount: 1 }
      return { rows: [], rowCount: sql.includes("INSERT INTO webhook_event_processed") ? 1 : 0 }
    })
    installRlsPoolHook(db)
    const container = { logger, resolve: (key: string): unknown => {
      if (key === "__pg_connection__") return db
      if (key === Modules.EVENT_BUS) return eventBus
      if (key === "logger") return logger
      if (key === "gp_market_loader") return { listActive: async () => ["bonbeauty"] }
      throw new Error(`unexpected resolve(${key})`)
    } }
    // Zastępujemy wyłącznie silnik sagi; subscriber, hydratacja, nośniki,
    // hook i procesor płatności są rzeczywiste. Żaden mock nie tworzy ALS.
    const workflowFactory = jest.mocked(stripeAudit.stripePaymentAuditWorkflow).mockReset().mockImplementation(() => ({
      run: async ({ input }: { input: stripeAudit.StripePaymentAuditWorkflowInput }) => ({
        result: await new StripePaymentAuditWorkflow(db as never, eventBus, logger)
          .process(input.eventType, input.payload),
      }),
    }) as never)
    jest.mocked(failPaymentWorkflow).mockReset()
    return { client, db, acquire, eventBus, scopes, container, workflowFactory, logger }
  }

  afterEach(() => { jest.mocked(stripeAudit.stripePaymentAuditWorkflow).mockReset(); _resetRlsPoolHook() })

  it.each([
    { label: "captured z order_id", name: "payment.captured", data: payload() },
    { label: "captured bez order_id", name: "payment.captured", data: { ...payload(), order_id: undefined } },
    { label: "failed", name: "payment.failed", data: { ...payload(), order_id: undefined, failure_code: "declined" } },
    { label: "refunded", name: "payment.refunded", data: { ...payload(), order_id: undefined } },
    { label: "canceled", name: "payment.canceled", data: { ...payload(), order_id: undefined } },
    ...stripeAudit.STRIPE_PAYMENT_EVENTS.map((name) => ({ label: `natywne ${name}`, name, data: { id: "pay_cap_1" } })),
  ])("AD-53: brak GP_INSTANCE_ID odmawia na wejściu subscribera $label przed acquire i emisją", async ({ name, data }) => {
    delete process.env.GP_INSTANCE_ID
    const f = subscriberFixture()
    const deniedBefore = getSystemMarketContextDenials({ reason: "instance_id_invalid", surface: "subscriber" })
    expect(marketContextStorage.getStore()).toBeUndefined()
    await expect(stripePaymentAuditSubscriber({ event: { name, data }, container: f.container } as never))
      .rejects.toMatchObject({
        name: SystemMarketContextError.name,
        error_code: "GP_SYSTEM_MARKET_CONTEXT_DENIED",
        reason: "instance_id_invalid",
        origin: { surface: "subscriber", name: "stripe-payment-audit" },
      })
    expect(f.workflowFactory).not.toHaveBeenCalled()
    expect(failPaymentWorkflow).not.toHaveBeenCalled()
    expect(f.db.transaction).not.toHaveBeenCalled()
    expect(f.db.raw).not.toHaveBeenCalled()
    expect(f.acquire).not.toHaveBeenCalled()
    expect(f.client.query).not.toHaveBeenCalled()
    expect(f.eventBus.emit).not.toHaveBeenCalled()
    expect(issueEntitlementsForAllLineItems).not.toHaveBeenCalled()
    expect(f.logger.error).toHaveBeenCalledWith("system market context denied")
    expect(getSystemMarketContextDenials({ reason: "instance_id_invalid", surface: "subscriber" })).toBe(deniedBefore + 1)
    expect(marketContextStorage.getStore()).toBeUndefined()
  })

  it.each([
    { label: "jawny rynek", data: { ...payload(), order_id: undefined } },
    { label: "natywne id", data: { id: "pay_cap_1" } },
  ])("gp-test: captured bez order_id przez subscriber bez ręcznego ALS — $label", async ({ data }) => {
    process.env.GP_INSTANCE_ID = "gp-test"
    const f = subscriberFixture()
    expect(marketContextStorage.getStore()).toBeUndefined()
    await stripePaymentAuditSubscriber({ event: { name: "payment.captured", data }, container: f.container } as never)
    expect(f.workflowFactory).toHaveBeenCalledTimes(1)
    expect(f.db.transaction).toHaveBeenCalledTimes(1)
    expect(f.acquire).toHaveBeenCalled()
    expect(f.scopes.every((scope) => expect.objectContaining({
      market_id: "bonbeauty", instance_id: "gp-test",
    }).asymmetricMatch(scope))).toBe(true)
    expect(f.client.query).toHaveBeenCalledWith("SET ROLE medusa_store")
    expect(f.client.query).toHaveBeenCalledWith(expect.stringContaining("set_config('app.gp_market_id'"), ["bonbeauty"])
    expect(f.client.query).toHaveBeenCalledWith(expect.stringContaining("set_config('app.gp_instance_id'"), ["gp-test"])
    expect(f.client.query).toHaveBeenCalledWith(expect.stringContaining("INSERT INTO webhook_event_processed"), expect.any(Array))
    const insert = f.client.query.mock.calls.find(([sql]) => sql.includes("INSERT INTO webhook_event_processed"))!
    expect(insert[1]?.slice(0, 2)).toEqual([
      "event_id" in data ? "evt_cap_1" : "medusa:payment.captured:pay_cap_1", "bonbeauty",
    ])
    expect(JSON.parse(insert[1]![2] as string)).toMatchObject({ event_type: "payment.captured", scope: "payment_intent:pi_cap_1" })
    expect(f.client.query).toHaveBeenCalledWith(expect.stringContaining("UPDATE webhook_event_processed"), [
      "webhook_before_order", "event_id" in data ? "evt_cap_1" : "medusa:payment.captured:pay_cap_1",
    ])
    expect(f.client.query).toHaveBeenCalledWith("COMMIT")
    expect(f.client.query).not.toHaveBeenCalledWith("ROLLBACK")
    expect(f.eventBus.emit).not.toHaveBeenCalled()
    expect(outboxEvents(f.client)).toContainEqual(expect.objectContaining({
      event_type: "gp.payments.payment_paid.v1",
      scope: expect.objectContaining({ market_id: "bonbeauty", instance_id: "gp-test" }),
      payload: expect.objectContaining({ payment_id: "pay_cap_1", provider_payment_id: "pi_cap_1" }),
    }))
    const sqls = f.client.query.mock.calls.map(([sql]) => sql)
    const outboxIndex = sqls.findIndex((sql) => sql.includes("INSERT INTO domain_event_outbox"))
    expect(outboxIndex).toBeGreaterThan(sqls.indexOf("BEGIN"))
    expect(outboxIndex).toBeLessThan(sqls.indexOf("COMMIT"))
    expect(issueEntitlementsForAllLineItems).not.toHaveBeenCalled()
    expect(marketContextStorage.getStore()).toBeUndefined()
  })
})

describe("Story 11.2 (review R-5) — subscriber stripe-payment-audit obsługuje nazwaną odmowę", () => {
  it("RuntimeInstanceIdentityError z workflow ⇒ osobny log z kodem i rzut dalej (bez częściowego zapisu)", async () => {
    const refused = new RuntimeInstanceIdentityError("stripe-payment-audit")
    const run = jest.fn().mockRejectedValue(refused)
    const logger = { info: jest.fn(), warn: jest.fn(), error: jest.fn() }
    jest.mocked(stripeAudit.stripePaymentAuditWorkflow).mockReturnValueOnce({ run } as never)
    await expect(
      stripePaymentAuditSubscriber({
        event: {
          name: "payment.captured",
          data: { event_id: "evt_1", payment_intent_id: "pi_1", request_id: "req_1" },
        },
        container: { logger },
      } as never)
    ).rejects.toBe(refused)
    expect(logger.error).toHaveBeenCalledWith(
      expect.stringContaining(`error_code=${RUNTIME_INSTANCE_UNCONFIGURED_ERROR_CODE}`)
    )
    expect(logger.error).not.toHaveBeenCalledWith(expect.stringContaining("failed:"))
  })
})

describe("Story 11.2 (review R-1) — VoucherService.resolveTransitionScope (cancel_booking → ACTIVE i pozostałe tranzycje serwisu)", () => {
  type ScopeBuilder = {
    resolveTransitionScope: (row: { id: string; market_id: string; sales_channel_id?: string | null }) => {
      instance_id: string
      market_id: string
    }
  }

  it("scope.instance_id = GP_INSTANCE_ID, nie id uprawnienia", () => {
    const svc = new VoucherService({}, {}) as unknown as ScopeBuilder
    const scope = svc.resolveTransitionScope({ id: ENT, market_id: "bonbeauty" })
    expect(scope.instance_id).toBe(RUNTIME)
    expect(scope.instance_id).not.toBe(ENT)
    expect(scope.market_id).toBe("bonbeauty")
  })

  it("brak GP_INSTANCE_ID ⇒ RuntimeInstanceIdentityError (bez domyślki)", () => {
    delete process.env.GP_INSTANCE_ID
    const svc = new VoucherService({}, {}) as unknown as ScopeBuilder
    expect(() => svc.resolveTransitionScope({ id: ENT, market_id: "bonbeauty" })).toThrow(
      RuntimeInstanceIdentityError
    )
  })
})

describe("Story 11.2 AC1 — VoucherService.refund_request (entitlement_refund_applied)", () => {
  it("brak GP_INSTANCE_ID: odmowa PRZED połączeniem z bazą", async () => {
    delete process.env.GP_INSTANCE_ID
    const connect = jest.fn()
    const svc = new VoucherService({}, {}) as unknown as {
      _testPool: unknown
      refund_request: VoucherService["refund_request"]
    }
    svc._testPool = { connect, query: jest.fn() }
    await expect(
      svc.refund_request(ENT, { refund_id: "r1", amount: 100, currency: "PLN" })
    ).rejects.toBeInstanceOf(RuntimeInstanceIdentityError)
    expect(connect).not.toHaveBeenCalled()
  })
})

// ── v1.17.0 Story 4.3 AC3 (KU-59.3) ─────────────────────────────────────────
import {
  LEGACY_ENTITLEMENT_SCOPED_CUTOFF_AT as CUTOFF_4_3,
  RUNTIME_INSTANCE_MISMATCH_ERROR_CODE as MISMATCH_4_3,
  classifyEnvelopeInstance as classify43,
} from "../../lib/runtime-instance-identity"

describe("Story 4.3 AC3 (KU-59.3) — koperta zastana po punkcie odcięcia = mismatch", () => {
  it("punkt odcięcia bez zmian (decyzja PO 2026-11-19)", () => {
    expect(CUTOFF_4_3).toBe("2026-11-15T00:00:00.000Z")
    expect(MISMATCH_4_3).toBe("GP_RUNTIME_INSTANCE_MISMATCH")
  })

  it("kształt zastany (instance_id = entitlement_id) po odcięciu ⇒ mismatch; przed ⇒ legacy", () => {
    const base = { envelope_instance_id: "ent_legacy_43", entitlement_id: "ent_legacy_43", runtime_instance_id: "gp-test" }
    expect(classify43({ ...base, occurred_at: "2026-11-15T00:00:00.000Z" })).toBe("mismatch")
    expect(classify43({ ...base, occurred_at: "2026-11-29T10:00:00.000Z" })).toBe("mismatch")
    expect(classify43({ ...base, occurred_at: null })).toBe("mismatch")
    expect(classify43({ ...base, occurred_at: "2026-11-14T23:59:59.999Z" })).toBe("legacy_entitlement_scoped")
  })
})
