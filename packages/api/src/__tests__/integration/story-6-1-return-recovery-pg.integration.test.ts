/** Realny odczyt storefrontu + migracje + FORCE RLS, wyłącznie własny schemat w *_test.
 * Bez dostępu do Stripe/Brevo: zastępujemy wyłącznie granice PSP i modułu notyfikacji. */
import { beforeAll, afterAll, beforeEach, describe, it, expect, jest } from "@jest/globals"
import { Client } from "pg"
import knexFactory, { type Knex } from "knex"
import { readFileSync } from "node:fs"
import path from "node:path"
import Ajv2020 from "ajv/dist/2020"
import addFormats from "ajv-formats"
import { handlePaymentChargeRead } from "../../api/store/carts/[id]/payment-charge/route"
import { defaultReadQuery } from "../../api/middlewares/cart-completion-psp-authority"
import { Migration20261114100000DeferredIssuanceTraceTable } from "../../migrations/Migration20261114100000DeferredIssuanceTraceTable"
import { Migration20261129120000PaymentReturnRecovery } from "../../migrations/Migration20261129120000PaymentReturnRecovery"
import { marketContextStorage } from "../../lib/market-context"
import { installRlsPoolHook } from "../../lib/rls-pool-hook"
import { recordDeferredIssuanceTrace, closeDeferredIssuanceTrace } from "../../lib/recovery/deferred-issuance-trace"
import { READ_DEFERRED_ISSUANCE_TRACE_POPULATION_SQL, mapDeferredIssuanceTraceRow } from "../../lib/recovery/recovery-population-read"
import returnCopy from "../../lib/payment/payment-return-copy.json"
import { CART_COMPLETE_LOCK_NAMESPACE, TRY_LOCK_SQL, UNLOCK_SQL } from "../../api/middlewares/cart-completion-psp-authority"
import { buyerMailDispositionFor } from "../../lib/payment/payment-return-state-table"

const SCHEMA = `story_6_1_${process.pid}`
const INSTANCE = "gp-test", MARKET = "bonbeauty", PI = "pi_story_61"

async function migration(client: Client, ctor: { prototype: object }) {
  const sql: string[] = []
  const m = Object.create(ctor.prototype); m.addSql = (s: string) => sql.push(s)
  await m.up(); for (const s of sql) await client.query(s)
}

describe("Story 6.1 r2 PG — wejście storefrontu, populacja i mail", () => {
  let admin: Client, db: Knex
  let skipProducer = false
  const send = jest.fn(async (_data: unknown) => ({ status: "success", external_id: "brevo_test_61" }))
  let listed: any[] = []
  const scope = { resolve(key: string) {
    if (key === "__pg_connection__") return db
    if (key === "notification") return { createNotifications: send, listNotifications: async () => listed }
    if (key === "logger") return { warn() {} }
    throw new Error(`Missing ${key}`)
  } }
  const read: typeof defaultReadQuery = async (s, sql, args) => {
    if ((skipProducer || process.env.GP_6_1_MUTANT_NO_PRODUCER === "1") && /INSERT INTO deferred_issuance_trace/.test(sql)) return []
    return defaultReadQuery(s, sql, args)
  }
  async function run(status = "requires_capture", market = MARKET) {
    const res: any = { status: () => res, json: (body: unknown) => { res.body = body; return res } }
    await marketContextStorage.run({ market_id: market, instance_id: INSTANCE }, () => handlePaymentChargeRead(
      { params: { id: "cart_story_61" }, scope } as never, res,
      { readQuery: read, retrievePaymentIntentStatus: async () => status }))
    return res.body
  }
  async function rows() { return (await admin.query("SELECT * FROM deferred_issuance_trace")).rows }
  function assertPositive(observed: any[]) {
    expect(observed).toHaveLength(1)
    expect(observed[0].buyer_mail).toMatchObject({ dispatch: "deferred", reason: "money_path_brake_engaged" })
  }
  beforeAll(async () => {
    if (!process.env.DATABASE_URL || !/_test$/.test(new URL(process.env.DATABASE_URL).pathname)) throw new Error("wymagana baza *_test")
    admin = new Client({ connectionString: process.env.DATABASE_URL }); await admin.connect()
    await admin.query(`CREATE SCHEMA ${SCHEMA}`)
    await admin.query(`SET search_path TO ${SCHEMA}, public`)
    await migration(admin, Migration20261114100000DeferredIssuanceTraceTable)
    await migration(admin, Migration20261129120000PaymentReturnRecovery)
    await admin.query(`CREATE TABLE cart (id text, email text, metadata jsonb, deleted_at timestamptz);
      CREATE TABLE order_cart (cart_id text, order_id text, deleted_at timestamptz);
      CREATE TABLE "order" (id text, deleted_at timestamptz);
      CREATE TABLE cart_payment_collection (cart_id text, payment_collection_id text, deleted_at timestamptz);
      CREATE TABLE payment_session (payment_collection_id text, provider_id text, data jsonb, deleted_at timestamptz);
      CREATE TABLE market_runtime_config (market_id text, money_path_brakes jsonb);
      GRANT USAGE ON SCHEMA ${SCHEMA} TO medusa_store;
      GRANT SELECT ON ALL TABLES IN SCHEMA ${SCHEMA} TO medusa_store`)
    await admin.query(`INSERT INTO cart VALUES ('cart_story_61','buyer@example.test','{"purchase_locale":"pl"}',NULL);
      INSERT INTO cart_payment_collection VALUES ('cart_story_61','paycol_61',NULL);
      INSERT INTO payment_session VALUES ('paycol_61','pp_stripe_stripe','{"id":"${PI}"}',NULL)`)
    db = knexFactory({ client: "pg", connection: { connectionString: process.env.DATABASE_URL, options: `-c search_path=${SCHEMA},public` }, pool: { min: 0, max: 4 } })
    installRlsPoolHook(db as never, { warn() {}, error() {} })
  })
  beforeEach(async () => {
    skipProducer = false; listed = []; send.mockReset(); send.mockImplementation(async () => ({ status: "success", external_id: "brevo_test_61" }))
    await admin.query("TRUNCATE deferred_issuance_trace, market_runtime_config")
    await admin.query(`INSERT INTO market_runtime_config VALUES ($1, '{"fr_9_delivery_idempotency":"engaged"}')`, [MARKET])
  })
  afterAll(async () => {
    await db?.destroy()
    if (admin) { await admin.query(`DROP SCHEMA IF EXISTS ${SCHEMA} CASCADE`); await admin.end() }
  })
  it("requires_capture po completion_failed: jeden rekord i dyspozycja; odczyt populacji recovery widzi wiersz", async () => {
    const body = await run(); await run()
    assertPositive(await rows())
    expect(body.buyer_mail.dispatch).toBe("deferred"); expect(send).not.toHaveBeenCalled()
    const population = await marketContextStorage.run({ market_id: MARKET, instance_id: INSTANCE }, () => defaultReadQuery(scope as never, READ_DEFERRED_ISSUANCE_TRACE_POPULATION_SQL, []))
    expect(population).toHaveLength(1)
    const row = mapDeferredIssuanceTraceRow(population[0])
    expect(row).toMatchObject({ population_id: `${PI}#psp-observation`, provenance: { kind: "runtime_observed", source: "return-resolver-psp-observation" }, payload: { stripe_event_id: null, deferral_reason: "charged_without_order" } })
    const schema = JSON.parse(readFileSync(path.resolve(process.cwd(), "../../specs/contracts/recovery/schemas/recovery-population.v1.schema.json"), "utf8"))
    const ajv = new Ajv2020({ strict: false, allErrors: true }); addFormats(ajv)
    const validate = ajv.compile(schema)
    expect(validate(row)).toBe(true)
    expect(row.contract_version).toBe("1.1.0")
    expect(validate({ ...row, contract_version: "1.0.0" })).toBe(false)
  })
  it("kontrola ujemna: brak obciążenia nie tworzy rekordu ani dyspozycji", async () => {
    const body = await run("requires_payment_method")
    expect(await rows()).toHaveLength(0); expect(body.buyer_mail).toBeNull()
  })
  it("mutant bez producenta obala kontrolę dodatnią", async () => {
    skipProducer = true; await run()
    const observed = await rows()
    expect(() => assertPositive(observed)).toThrow()
    expect(await rows()).toHaveLength(0)
  })
  it("hamulec zaciągnięty: ledger deferred, projekcja strony bez sent", async () => {
    const body = await run("succeeded")
    const disposition = buyerMailDispositionFor("charged_without_order", body.buyer_mail)
    expect(disposition?.dispatch).toBe("deferred")
    expect(disposition?.dispatch).not.toBe("sent")
  })
  it("równoległy odczyt i webhook Path Y po obserwacji nie dublują PI", async () => {
    await Promise.all([run(), run(), run()])
    await recordDeferredIssuanceTrace(admin as never, { stripe_event_id: "evt_61", payment_intent_id: PI, instance_id: INSTANCE, market_id: MARKET, psp_occurred_at: new Date().toISOString(), sla_seconds: 3600 })
    expect(await rows()).toHaveLength(1)
  })
  it("Path Y przed obserwacją także pozostawia jeden wiersz; zamknięcie po PI obejmuje genezę obserwacji", async () => {
    await recordDeferredIssuanceTrace(admin as never, { stripe_event_id: "evt_61_first", payment_intent_id: PI, instance_id: INSTANCE, market_id: MARKET, psp_occurred_at: new Date().toISOString(), sla_seconds: 3600 })
    await run(); expect(await rows()).toHaveLength(1)
    await admin.query("TRUNCATE deferred_issuance_trace"); await run()
    await closeDeferredIssuanceTrace(admin as never, { stripe_event_id: "evt_61_later", instance_id: INSTANCE, market_id: MARKET, order_id: "order_61", closure_path: "webhook_live_issue", evidence: { payment_intent_id: PI } })
    expect((await rows())[0].state).toBe("issued_after_link")
  })
  it("zwolniony hamulec: trwały sent dopiero po potwierdzeniu istniejącego modułu dostawy", async () => {
    await admin.query(`UPDATE market_runtime_config SET money_path_brakes = '{"fr_9_delivery_idempotency":"released"}'`)
    const body = await run(); await run()
    expect(body.buyer_mail.dispatch).toBe("sent"); expect(send).toHaveBeenCalledTimes(1)
  })
  it.each(["pl", "en", "ua", "de"] as const)("locale %s z koszyka wybiera treść i język dostawy", async (locale) => {
    await admin.query(`UPDATE market_runtime_config SET money_path_brakes = '{"fr_9_delivery_idempotency":"released"}'`)
    await admin.query(`UPDATE cart SET metadata = jsonb_build_object('purchase_locale', $1::text)`, [locale])
    await run()
    expect(send).toHaveBeenCalledWith(expect.objectContaining({ data: expect.objectContaining({ locale, ...returnCopy[locale] }) }))
  })
  it("pending zachowuje lease, a przeterminowane queued odczytuje sukces bez ponownej wysyłki", async () => {
    await admin.query(`UPDATE market_runtime_config SET money_path_brakes = '{"fr_9_delivery_idempotency":"released"}'`)
    send.mockResolvedValueOnce({ status: "pending", external_id: "" })
    expect((await run()).buyer_mail.dispatch).toBe("queued")
    expect((await rows())[0].buyer_mail.claimed_at).toBeTruthy()
    await admin.query(`UPDATE deferred_issuance_trace SET buyer_mail = buyer_mail || jsonb_build_object('claimed_at', statement_timestamp() - interval '6 minutes')`)
    listed = [{ id: "noti_61", status: "success", external_id: "brevo_existing" }]
    expect((await run()).buyer_mail.dispatch).toBe("sent")
    expect(send).toHaveBeenCalledTimes(1)
  })
  it("failure istniejącej notyfikacji ponawia jej ID i czyta ledger po undefined Medusy", async () => {
    await admin.query(`UPDATE market_runtime_config SET money_path_brakes = '{"fr_9_delivery_idempotency":"released"}'`)
    listed = [{ id: "noti_existing_61", status: "failure" }]
    send.mockImplementationOnce(async (payload: any) => {
      expect(payload.id).toBe("noti_existing_61")
      listed = [{ id: payload.id, status: "success", external_id: "brevo_retry" }]
      return undefined as any
    })
    expect((await run()).buyer_mail.dispatch).toBe("sent")
  })
  it("completion podczas odczytu PSP nie tworzy spóźnionego recovery ani maila", async () => {
    const res: any = { status: () => res, json: (body: unknown) => { res.body = body; return res } }
    await marketContextStorage.run({ market_id: MARKET, instance_id: INSTANCE }, () => handlePaymentChargeRead(
      { params: { id: "cart_story_61" }, scope } as never, res, { readQuery: read, retrievePaymentIntentStatus: async () => {
        await admin.query(`INSERT INTO "order" VALUES ('order_61', NULL); INSERT INTO order_cart VALUES ('cart_story_61', 'order_61', NULL)`)
        return "succeeded"
      } }))
    expect(await rows()).toHaveLength(0); expect(send).not.toHaveBeenCalled()
    expect(res.body).toMatchObject({ return_row: "success", order_exists: true })
    await admin.query(`TRUNCATE "order", order_cart`)
  })
  it("trwająca saga completion blokuje producenta i nie traci blokady przy odczycie", async () => {
    const key = `${CART_COMPLETE_LOCK_NAMESPACE}cart_story_61`
    await admin.query(TRY_LOCK_SQL, [key])
    try { await run(); expect(await rows()).toHaveLength(0) }
    finally { await admin.query(UNLOCK_SQL, [key]) }
    await run(); expect(await rows()).toHaveLength(1)
  })
  it("RLS nie ujawnia wiersza innego rynku", async () => {
    await run()
    const other = await marketContextStorage.run({ market_id: "bonevent", instance_id: INSTANCE }, () => defaultReadQuery(scope as never, READ_DEFERRED_ISSUANCE_TRACE_POPULATION_SQL, []))
    expect(other).toHaveLength(0)
  })
})
