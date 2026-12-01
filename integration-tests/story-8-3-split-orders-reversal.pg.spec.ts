/**
 * ADR-270 amendment 2026-11-28: S1-S4 through the real Mercur saga, payment
 * module and installed core-flows patch. The fixture application registers
 * the GP source hook using the same workflow loader as production.
 *
 * Launcher: isolated *_test DB marked pg_profile, gp-test PostgreSQL :55432.
 * The runner creates/drops only gp_story_8_3_reversal_<worker>_test.
 * Do not run against the live stack and do not install dependencies here.
 */
import fs from "node:fs"
import path from "node:path"
import { randomUUID } from "node:crypto"
import { medusaIntegrationTestRunner } from "@medusajs/test-utils"
import { ContainerRegistrationKeys, Modules } from "@medusajs/framework/utils"
import { StepResponse } from "@medusajs/framework/workflows-sdk"
import { completeCartWithSplitOrdersWorkflow } from "@mercurjs/core/workflows"
import { stripeReversalProbe as probe } from "./story-8-3-app/providers"
import { fixtureStoreKeyHook, withStory83Market } from "./story-8-3-app/market-context"
import { acquireFreshPgConnection } from "../packages/api/src/lib/payment/stripe-payment-intent-transport"
import { findUnreversedAuthorizations } from "../packages/api/src/lib/payment/cart-completion-authorization-guard"
import { registerStoreKeyMarketContextHook, resolveMedusaApiLoader } from "../packages/api/src/lib/framework-patch-guard"
import { COMPENSATION_FAILURE_ALERT_CODE } from "../packages/api/src/lib/payment/money-path-compensation-registry"
import { cartCompletionAlarmDeps } from "../packages/api/src/api/middlewares/cart-completion-authorization-guard"
import { Migration20260818090000MoneyPathCompensationFailureTable } from "../packages/api/src/migrations/Migration20260818090000MoneyPathCompensationFailureTable"
import { Migration20261114120000MoneyPathCompensationFailureRecoveryColumns } from "../packages/api/src/migrations/Migration20261114120000MoneyPathCompensationFailureRecoveryColumns"
import { Migration20261128090000AlertDeliveryDurableRow } from "../packages/api/src/migrations/Migration20261128090000AlertDeliveryDurableRow"

jest.setTimeout(180_000)
const providerId = "pp_story83_story83"
const application = path.join(__dirname, "story-8-3-app")
const hooks = completeCartWithSplitOrdersWorkflow.hooks as unknown as {
  orderGroupCreated: (invoke: (input: unknown) => Promise<StepResponse<undefined>>) => void
}
hooks.orderGroupCreated(async () => {
  if (probe.failAfterAuthorization) throw new Error("story83 orderGroupCreated injected failure")
  return new StepResponse()
})

// F4 remains mandatory; the fixed test market also covers original key verification.
registerStoreKeyMarketContextHook(resolveMedusaApiLoader(), fixtureStoreKeyHook)

medusaIntegrationTestRunner({
  inApp: true,
  cwd: application,
  medusaConfigFile: application,
  dbName: `gp_story_8_3_reversal_${randomUUID().replaceAll("-", "").slice(0, 16)}_test`,
  env: { PORT: "", REDIS_URL: "" },
  testSuite: ({ api, getContainer, dbConnection }) => {
    let sent: Array<{ code: string }>

    beforeAll(async () => {
      // test-utils 2.14.2 exposes a lazy Knex proxy and a lazy app container.
      // Both exist only after the runner finishes migrations and app startup.
      expect(getContainer()).not.toBeNull()
      expect(typeof dbConnection.raw).toBe("function")
      // ADR-276: kontekst fixture nie przenika do niejawnego odczytu runtime.
      await expect(getContainer().resolve<any>(ContainerRegistrationKeys.PG_CONNECTION).raw("SELECT 1")).rejects.toThrow("missing_market_context")
      await expect(getContainer().resolve<any>(Modules.WORKFLOW_ENGINE).listWorkflowExecutions({})).resolves.toEqual(expect.any(Array))
      const installedMain = require.resolve("@medusajs/core-flows", { paths: [require.resolve("@medusajs/medusa")] })
      const installedStep = fs.readFileSync(path.join(path.dirname(installedMain), "payment/steps/authorize-payment-session.js"), "utf8")
      expect(installedStep).toContain("captured payment cannot be cancelled")
      // Execute the actual migration carriers, rather than a test copy of DDL.
      // test-utils tears down data with TRUNCATE (including beforeEach on later
      // tests), not DROP SCHEMA/TABLE: these schema changes survive every case.
      for (const Migration of [
        Migration20260818090000MoneyPathCompensationFailureTable,
        Migration20261114120000MoneyPathCompensationFailureRecoveryColumns,
        Migration20261128090000AlertDeliveryDurableRow,
      ]) {
        const statements: string[] = []
        const migration = Object.create(Migration.prototype)
        migration.addSql = (sql: string) => statements.push(sql)
        await migration.up()
        for (const sql of statements) await dbConnection.raw(sql)
      }
    })

    beforeEach(() => {
      probe.reset()
      sent = []
      cartCompletionAlarmDeps.deliverDeps = {
        channels: [{ kind: "webhook", deliver: async (alert) => { sent.push({ code: alert.code }) } }],
      }
    })
    afterAll(() => { delete cartCompletionAlarmDeps.deliverDeps })

    const fixture = (initialStatus: "requires_action" | "requires_capture" | "succeeded") => withStory83Market(async () => {
      const container = getContainer()
      const channel = await container.resolve<any>(Modules.SALES_CHANNEL).createSalesChannels({ name: "story83" })
      const region = await container.resolve<any>(Modules.REGION).createRegions({ name: "story83", currency_code: "pln", countries: ["pl"] })
      const products: any[] = []
      const link = container.resolve<any>("remoteLink")
      // Two sellers reproduce the multi-order payment_collection cardinality.
      for (const n of [1, 2]) {
        const seller = await container.resolve<any>("seller").createSellers({
          name: `story83 seller ${n}`, handle: `story83-${n}`, email: `seller${n}@story83.test`, currency_code: "pln",
        })
        const product = await container.resolve<any>(Modules.PRODUCT).createProducts({
          title: `story83 digital ${n}`, handle: `story83-digital-${n}`, status: "published",
          options: [], variants: [{ title: "digital", manage_inventory: false, options: {} }],
        })
        await link.create({ [Modules.PRODUCT]: { product_id: product.id }, seller: { seller_id: seller.id } })
        products.push(product)
      }
      const cart = await container.resolve<any>(Modules.CART).createCarts({
        currency_code: "pln", region_id: region.id, sales_channel_id: channel.id,
        email: "buyer@story83.test", metadata: { market_id: "story83" },
        items: products.map((product) => ({
          title: product.title, variant_id: product.variants[0].id, product_id: product.id,
          quantity: 1, unit_price: 50, requires_shipping: false,
        })),
      })
      const payment = container.resolve<any>(Modules.PAYMENT)
      const collection = await payment.createPaymentCollections({ amount: 100, currency_code: "pln" })
      await link.create({ [Modules.CART]: { cart_id: cart.id }, [Modules.PAYMENT]: { payment_collection_id: collection.id } })
      const session = await payment.createPaymentSession(collection.id, {
        provider_id: providerId, amount: 100, currency_code: "pln", data: { initial_status: initialStatus },
      })
      const key = await container.resolve<any>(Modules.API_KEY).createApiKeys({
        title: "story83", type: "publishable", created_by: "story83-test",
      })
      await link.create({ [Modules.API_KEY]: { publishable_key_id: key.id }, [Modules.SALES_CHANNEL]: { sales_channel_id: channel.id } })
      return { cart, session, collection, headers: { "x-publishable-api-key": key.token } }
    })

    const run = (cartId: string) => withStory83Market(() => completeCartWithSplitOrdersWorkflow(getContainer()).run({
      input: { cart_id: cartId }, throwOnError: false,
    }))
    const httpComplete = (f: Awaited<ReturnType<typeof fixture>>) => api.post(
      `/store/carts/${f.cart.id}/complete`, {}, { headers: f.headers, validateStatus: () => true },
    )
    async function failures() {
      return (await dbConnection.raw("SELECT failure_code FROM money_path_compensation_failure")).rows
    }
    const probeUnreversed = (cartId: string) => withStory83Market(async () => {
      const handle = await acquireFreshPgConnection(getContainer())
      if (!handle) throw new Error("missing real PG_CONNECTION")
      try { return await findUnreversedAuthorizations(handle.client, cartId) }
      finally { handle.release() }
    })
    async function settleGuard() {
      // res.finish launches the read-only probe asynchronously after HTTP response.
      await new Promise((resolve) => setTimeout(resolve, 100))
    }
    async function assertRolledBackAndUnlocked(cartId: string) {
      expect((await dbConnection.raw('SELECT id FROM "order" WHERE deleted_at IS NULL')).rows).toEqual([])
      const locking = getContainer().resolve<any>(Modules.LOCKING)
      await locking.acquire(cartId, { ownerId: "story83-proof", expire: 1 })
      await locking.release(cartId, { ownerId: "story83-proof" })
    }

    it("S1 HTTP: requires_more leaves PI untouched; retry after 3DS creates two orders with one capture", async () => {
      const f = await fixture("requires_action")
      const response = await httpComplete(f)
      expect(response.status).toBe(400)
      expect(response.data.type).toBe("not_allowed")
      expect(probe.cancel).toEqual([])
      expect(probe.refund).toEqual([])
      expect(probe.delete).toEqual([])
      expect(probe.intents.get(f.session.data.id)).toBe("requires_action")
      expect((await dbConnection.raw("SELECT id FROM payment")).rows).toEqual([])
      expect((await dbConnection.raw("SELECT status FROM payment_session WHERE id = ?", [f.session.id])).rows[0].status).toBe("requires_more")
      probe.intents.set(f.session.data.id, "succeeded")
      // Stripe captured exactly once while confirming 3DS, before completion retries.
      probe.capture.push(f.session.data.id)
      const retry = await httpComplete(f)
      expect(retry.status).toBe(200)
      expect(retry.data.type).toBe("order_group")
      expect((await dbConnection.raw('SELECT id FROM "order" WHERE deleted_at IS NULL')).rows).toHaveLength(2)
      expect(probe.capture).toEqual([f.session.data.id])
      expect(probe.cancel).toEqual([])
      expect(probe.refund).toEqual([])
      await settleGuard()
      expect(await failures()).toEqual([])
    })

    it("S2: uncaptured authorization is canceled once and leaves no failure or alarm", async () => {
      const f = await fixture("requires_capture")
      probe.failAfterAuthorization = true
      const execution = await run(f.cart.id)
      expect(execution.errors).not.toHaveLength(0)
      expect(probe.cancel).toEqual([f.session.data.id])
      expect(probe.refund).toEqual([])
      const row = (await dbConnection.raw("SELECT canceled_at FROM payment WHERE payment_session_id = ?", [f.session.id])).rows[0]
      expect(row.canceled_at).not.toBeNull()
      expect(await probeUnreversed(f.cart.id)).toEqual([])
      expect(await failures()).toEqual([])
      expect(sent).toEqual([])
      await assertRolledBackAndUnlocked(f.cart.id)
    })

    it("S2 cancel failure: saga propagates compensate error; HTTP guard records one row and delivers alarm", async () => {
      const f = await fixture("requires_capture")
      probe.failAfterAuthorization = probe.failCancel = true
      const execution = await run(f.cart.id)
      // run().errors includes INVOKE only in SDK 2.14.2. Inspect the real
      // transaction for compensate errors, including propagated provider errors.
      expect(execution.transaction.getErrors()).toEqual(expect.arrayContaining([
        expect.objectContaining({ handlerType: "compensate", action: expect.stringContaining("authorize-payment-session") }),
      ]))
      // idempotent:false creates a second failed completion. The uncanceled
      // payment is still selected; the real HTTP wrapper now observes it.
      await httpComplete(f)
      await settleGuard()
      expect(await failures()).toHaveLength(1)
      expect(sent).toEqual([{ code: COMPENSATION_FAILURE_ALERT_CODE }])
      await assertRolledBackAndUnlocked(f.cart.id)
    })

    it("S3 HTTP: captured payment is refunded once, session replaced, and retry cannot order against the refunded payment", async () => {
      const f = await fixture("succeeded")
      probe.failAfterAuthorization = true
      const response = await httpComplete(f)
      expect(response.status).toBeGreaterThanOrEqual(400)
      expect(probe.refund).toEqual([{ id: f.session.data.id, amount: 100 }])
      expect(probe.cancel).toEqual([])
      expect(probe.delete).toContain(f.session.data.id)
      expect(await probeUnreversed(f.cart.id)).toEqual([])
      const oldSessions = (await dbConnection.raw("SELECT deleted_at FROM payment_session WHERE id = ?", [f.session.id])).rows
      expect(oldSessions).toEqual([])
      const sessions = (await dbConnection.raw("SELECT id FROM payment_session WHERE payment_collection_id = ? AND deleted_at IS NULL", [f.collection.id])).rows
      expect(sessions).toHaveLength(1)
      expect(sessions[0].id).not.toBe(f.session.id)
      await settleGuard()
      expect(await failures()).toEqual([])
      expect(sent).toEqual([])
      await assertRolledBackAndUnlocked(f.cart.id)
      probe.failAfterAuthorization = false
      const retry = await httpComplete(f)
      // An unconfirmed fresh PI requires confirmation; the refunded old PI
      // cannot make this completion succeed through authorize idempotency.
      expect(retry.status).toBe(400)
      expect(retry.data.type).toBe("not_allowed")
      await assertRolledBackAndUnlocked(f.cart.id)
      const freshSession = (await dbConnection.raw("SELECT data FROM payment_session WHERE id = ?", [sessions[0].id])).rows[0]
      probe.intents.set(freshSession.data.id, "succeeded")
      probe.capture.push(freshSession.data.id)
      const confirmedRetry = await httpComplete(f)
      expect(confirmedRetry.status).toBe(200)
      expect(confirmedRetry.data.type).toBe("order_group")
      expect((await dbConnection.raw('SELECT id FROM "order" WHERE deleted_at IS NULL')).rows).toHaveLength(2)
      const active = (await dbConnection.raw("SELECT payment_session_id FROM payment WHERE canceled_at IS NULL AND payment_session_id IN (SELECT id FROM payment_session WHERE deleted_at IS NULL)")).rows
      expect(active.map((p: any) => p.payment_session_id)).toEqual([sessions[0].id])
      expect(probe.refund).toHaveLength(1)
    })

    it("S4: provider refund failure is a hook compensate error with exactly one durable failure and deliverAlert", async () => {
      const f = await fixture("succeeded")
      probe.failAfterAuthorization = probe.failRefund = true
      const execution = await run(f.cart.id)
      // run().errors includes INVOKE only in SDK 2.14.2. Inspect the real
      // transaction for compensate errors, including propagated provider errors.
      expect(execution.transaction.getErrors()).toEqual(expect.arrayContaining([
        expect.objectContaining({ handlerType: "compensate", action: expect.stringContaining("beforePaymentAuthorization") }),
      ]))
      expect(probe.refund).toEqual([{ id: f.session.data.id, amount: 100 }])
      expect(probe.delete).toEqual([])
      expect(await failures()).toEqual([{ failure_code: "cart_completion_failed_captured_payment_not_refunded" }])
      // The HTTP probe must not produce another failure for this purchase.
      expect(await probeUnreversed(f.cart.id)).toEqual([])
      expect(sent).toEqual([{ code: COMPENSATION_FAILURE_ALERT_CODE }])
      expect((await dbConnection.raw("SELECT status FROM alert_delivery")).rows).toEqual([{ status: "delivered" }])
      await assertRolledBackAndUnlocked(f.cart.id)
    })
  },
})
