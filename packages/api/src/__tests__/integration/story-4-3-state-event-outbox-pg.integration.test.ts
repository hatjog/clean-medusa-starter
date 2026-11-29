/**
 * Story 4.3 — producent zmiany stanu zapisuje kopertę jako wiersz outboxu 4.2 w TEJ SAMEJ
 * transakcji, przez klienta `pg` z dialektem `$N` (kształt transakcji producentów
 * `Postgres*Tx` z `resolveMoneyPathPgPool`), na REALNYM PostgreSQL (*_test, gp-test).
 *
 * Kontrola dodatnia: zatwierdzona tranzycja = wiersz outboxu z `instance_id` runtime.
 * Kontrola ujemna: rollback transakcji producenta = brak wiersza (stan nie przechodzi bez
 * zdarzenia i zdarzenie nie przechodzi bez stanu). Mutant `GP_STATE_EVENT_MUTANT=no_outbox`
 * (okablowanie bez `appendOutbox`) czerwieni przypadek dodatni.
 */
import { afterAll, beforeAll, describe, expect, it } from "@jest/globals"
import { Client } from "pg"
import knexFactory, { type Knex } from "knex"

import { Migration1779022000000 } from "../../modules/voucher/migrations/1779022000000_create_domain_event_outbox"
import { wireEntitlementTransitionPersisted } from "../../modules/voucher/entitlement-transition-wiring"
import { EntitlementInstanceState } from "../../modules/voucher/models/entitlement"
import { appendStateEventOnClient } from "../../modules/voucher/state-event-producer"
import { requireRuntimeInstanceId } from "../../lib/runtime-instance-identity"

const enabled = process.env.GP_RUN_MIGRATION_INTEGRATION === "1" && !!process.env.DATABASE_URL
const MUTANT = process.env.GP_STATE_EVENT_MUTANT ?? ""
const RUN = `s43-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`
const INSTANCE = `inst-${RUN}`
const MARKET = "market-a"
const describeOrSkip = enabled ? describe : describe.skip

describeOrSkip("Story 4.3 — koperta producenta jako wiersz outboxu w transakcji (PostgreSQL)", () => {
  let admin: Knex

  async function producerTx(entitlementId: string, fail: boolean): Promise<void> {
    const client = new Client({ connectionString: process.env.DATABASE_URL as string })
    await client.connect()
    try {
      await client.query("BEGIN")
      await client.query("SET LOCAL ROLE medusa_store")
      await client.query(
        "SELECT set_config('app.gp_instance_id', $1, true), set_config('app.gp_market_id', $2, true)",
        [INSTANCE, MARKET]
      )
      await wireEntitlementTransitionPersisted(
        {
          appendAudit: async () => undefined,
          ...(MUTANT === "no_outbox" ? {} : { appendOutbox: (event) => appendStateEventOnClient(client, event) }),
        },
        {
          from: EntitlementInstanceState.ACTIVE,
          to: EntitlementInstanceState.REDEMPTION_REQUESTED,
          entitlement_id: entitlementId,
          scope: { instance_id: requireRuntimeInstanceId("story-4-3-pg", INSTANCE), market_id: MARKET },
          actor: "system",
          occurred_at: new Date().toISOString(),
          transition_seq: `${RUN}:${entitlementId}`,
        }
      )
      if (fail) throw new Error("producer_rollback")
      await client.query("COMMIT")
    } catch (err) {
      await client.query("ROLLBACK")
      if (!fail) throw err
    } finally {
      await client.end()
    }
  }

  async function rows(entitlementId: string) {
    const r = await admin.raw(
      "SELECT instance_id, market_id, event_type, envelope->'scope'->>'instance_id' AS scope_instance FROM domain_event_outbox WHERE instance_id = ? AND entitlement_id = ?",
      [INSTANCE, entitlementId]
    )
    return r.rows as Array<Record<string, string>>
  }

  beforeAll(async () => {
    admin = knexFactory({ client: "pg", connection: process.env.DATABASE_URL as string, pool: { min: 0, max: 2 } })
    const sql: string[] = []
    await Migration1779022000000.prototype.up.call({ addSql: (s: string) => sql.push(s) })
    await admin.transaction(async (trx) => {
      for (const s of sql) await trx.raw(s)
    })
  })

  afterAll(async () => {
    if (admin) {
      await admin.transaction(async (trx) => {
        await trx.raw("ALTER TABLE domain_event_outbox DISABLE TRIGGER domain_event_outbox_guard_trg")
        await trx.raw("DELETE FROM domain_event_outbox WHERE instance_id = ?", [INSTANCE])
        await trx.raw("ALTER TABLE domain_event_outbox ENABLE TRIGGER domain_event_outbox_guard_trg")
      })
      await admin.destroy()
    }
  })

  it("kontrola dodatnia: zatwierdzona tranzycja = wiersz outboxu z instance_id runtime", async () => {
    await producerTx("ent_43_commit", false)
    expect(await rows("ent_43_commit")).toEqual([
      {
        instance_id: INSTANCE,
        market_id: MARKET,
        event_type: "gp.entitlements.entitlement_state_changed.v1",
        scope_instance: INSTANCE,
      },
    ])
  })

  it("kontrola ujemna: rollback transakcji producenta = brak wiersza outboxu", async () => {
    await producerTx("ent_43_rollback", true)
    expect(await rows("ent_43_rollback")).toEqual([])
  })
})
