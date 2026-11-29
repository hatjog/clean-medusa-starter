/**
 * Story 4.2 — transakcyjny outbox toru pieniądza na REALNYM PostgreSQL (AD-80, ADR-269 T3-A).
 *
 * Uchwyt bazy = Knex (kształt `PG_CONNECTION`), transakcje pod `SET LOCAL ROLE medusa_store`
 * z kontekstem instancji i rynku (`app.gp_instance_id`, `app.gp_market_id`) — tak, jak ustawia
 * je hook RLS przy acquire. Migracja `1779022000000` jest stosowana na izolowanej bazie `*_test`
 * (profil `test:integration:transactional-outbox-pg`); każdy przebieg ma WŁASNĄ `instance_id`,
 * a sprzątanie po przebiegu wyłącza trigger append-only wyłącznie dla wierszy tego przebiegu.
 *
 * Mutanty (czerwony przebieg, NFR-1): `GP_OUTBOX_MUTANT` =
 *   post_commit (KU-80.1) · outside_trx (KU-80.2) · no_dlq / no_alarm (KU-80.4) · no_dedup (KU-80.5).
 */
import { afterAll, beforeAll, describe, expect, it } from "@jest/globals"
import knexFactory, { type Knex } from "knex"

import { Migration1779022000000 } from "../../modules/voucher/migrations/1779022000000_create_domain_event_outbox"
import { Migration1779024000000 } from "../../modules/voucher/migrations/1779024000000_complete_state_event_outbox"
import {
  appendOutboxEvent,
  consumeOutboxEventOnce,
  INSERT_OUTBOX_SQL,
  outboxIdOf,
  relayOutboxForMarket,
  type EnvelopeV1,
  type OutboxKnexLike,
} from "../../modules/voucher/domain-event-outbox"
import { toKnexPositionalSql } from "../../lib/knex-positional-sql"
import { installRlsPoolHook } from "../../lib/rls-pool-hook"
import { runDomainEventOutboxRelay } from "../../jobs/domain-event-outbox-relay"

const enabled = process.env.GP_RUN_MIGRATION_INTEGRATION === "1" && !!process.env.DATABASE_URL
const MUTANT = process.env.GP_OUTBOX_MUTANT ?? ""
const RUN = `s42-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`
const INSTANCE = `inst-${RUN}`
const MARKET = "market-a"

function envelope(entitlementId: string, key: string, occurredAt: string): EnvelopeV1 {
  return {
    schema_version: "1",
    event_type: "gp.entitlements.entitlement_state_changed.v1",
    occurred_at: occurredAt,
    actor: "system",
    scope: { instance_id: INSTANCE, market_id: MARKET },
    idempotency_key: key,
    payload: { entitlement_id: entitlementId, from_state: "ISSUED", to_state: "ACTIVE" },
  }
}

const describeOrSkip = enabled ? describe : describe.skip

describeOrSkip("Story 4.2 — outbox transakcyjny toru pieniądza na PostgreSQL", () => {
  let admin: Knex
  const opened: Knex[] = []

  function connect(): Knex {
    const k = knexFactory({ client: "pg", connection: process.env.DATABASE_URL as string, pool: { min: 0, max: 2 } })
    opened.push(k)
    return k
  }

  /** Transakcja jak pod hookiem RLS: rola runtime + GUC instancji i rynku. */
  async function scoped<T>(k: Knex, work: (trx: Knex.Transaction) => Promise<T>): Promise<T> {
    return k.transaction(async (trx) => {
      await trx.raw("SET LOCAL ROLE medusa_store")
      await trx.raw("SELECT set_config('app.gp_instance_id', ?, true), set_config('app.gp_market_id', ?, true)", [INSTANCE, MARKET])
      return work(trx)
    })
  }

  /** `PG_CONNECTION` w kontekście rynku (uchwyt przekaźnika). */
  function hooked(k: Knex): OutboxKnexLike {
    return {
      raw: (s, b) => k.raw(s, (b ?? []) as Knex.RawBinding[]) as unknown as Promise<unknown>,
      transaction: (work) => scoped(k, (trx) => work(trx as unknown as OutboxKnexLike)),
    }
  }

  /** Mutator: zmiana stanu + koperta w jednej transakcji (wariant mutanta — poza nią). */
  async function mutate(k: Knex, entitlementId: string, key: string, opts: { fail?: boolean; crashAfterCommit?: boolean } = {}) {
    const env = envelope(entitlementId, key, new Date().toISOString())
    await scoped(k, async (trx) => {
      await trx.raw("INSERT INTO story_4_2_state_probe (run_id, entitlement_id, state) VALUES (?, ?, 'ACTIVE')", [RUN, `${entitlementId}:${key}`])
      if (MUTANT === "outside_trx") {
        // Mutant KU-80.2: zapis koperty osobnym połączeniem (autocommit), poza transakcją mutatora.
        const other = connect()
        await scoped(other, async (t2) => {
          const { text, bindings } = toKnexPositionalSql(INSERT_OUTBOX_SQL, [
            outboxIdOf(INSTANCE, MARKET, key), INSTANCE, MARKET, entitlementId, env.event_type, key, JSON.stringify(env), env.occurred_at,
          ])
          await t2.raw(text, bindings as Knex.RawBinding[])
        })
      } else if (MUTANT !== "post_commit") {
        await appendOutboxEvent(trx as unknown as OutboxKnexLike, env)
      }
      if (opts.fail) throw new Error("mutator_rollback")
    }).catch((err) => {
      if (!opts.fail) throw err
    })
    // Mutant KU-80.1: koperta po COMMIT — proces pada w szczelinie, zanim ją zapisze.
    if (MUTANT === "post_commit" && !opts.fail && !opts.crashAfterCommit) {
      await scoped(k, (trx) => appendOutboxEvent(trx as unknown as OutboxKnexLike, env))
    }
    return outboxIdOf(INSTANCE, MARKET, key)
  }

  async function outboxRows(where: string, bindings: Knex.RawBinding[] = []) {
    const r = await admin.raw(
      `SELECT outbox_id, entitlement_id, delivery_state, attempt_count FROM domain_event_outbox WHERE instance_id = ? AND ${where}`,
      [INSTANCE, ...bindings]
    )
    return r.rows as Array<{ outbox_id: string; entitlement_id: string; delivery_state: string; attempt_count: number }>
  }

  beforeAll(async () => {
    admin = connect()
    const sql: string[] = []
    await Migration1779022000000.prototype.up.call({ addSql: (s: string) => sql.push(s) })
    await Migration1779024000000.prototype.up.call({ addSql: (s: string) => sql.push(s) })
    await admin.transaction(async (trx) => {
      for (const s of sql) await trx.raw(s)
    })
    await admin.raw("CREATE TABLE IF NOT EXISTS story_4_2_state_probe (run_id TEXT NOT NULL, entitlement_id TEXT NOT NULL, state TEXT NOT NULL)")
    await admin.raw("CREATE TABLE IF NOT EXISTS story_4_2_effect_probe (run_id TEXT NOT NULL, outbox_id TEXT NOT NULL)")
    await admin.raw("GRANT SELECT, INSERT ON story_4_2_state_probe, story_4_2_effect_probe TO medusa_store")
  })

  afterAll(async () => {
    if (admin) {
      await admin.transaction(async (trx) => {
        await trx.raw("ALTER TABLE domain_event_outbox DISABLE TRIGGER domain_event_outbox_guard_trg")
        await trx.raw("DELETE FROM domain_event_outbox WHERE instance_id = ?", [INSTANCE])
        await trx.raw("ALTER TABLE domain_event_outbox ENABLE TRIGGER domain_event_outbox_guard_trg")
        await trx.raw("DELETE FROM domain_event_outbox_consumption WHERE instance_id = ?", [INSTANCE])
        await trx.raw("DELETE FROM mor_policy_dlq_entry WHERE instance_id = ?", [INSTANCE])
        await trx.raw("DELETE FROM story_4_2_state_probe WHERE run_id = ?", [RUN])
        await trx.raw("DELETE FROM story_4_2_effect_probe WHERE run_id = ?", [RUN])
      })
    }
    for (const k of opened) await k.destroy().catch(() => undefined)
  })

  describe("AC1 schema", () => {
    it("kolumny tabeli outboxu", async () => {
      const r = await admin.raw(
        "SELECT column_name FROM information_schema.columns WHERE table_name = 'domain_event_outbox' ORDER BY column_name"
      )
      expect(r.rows.map((x: { column_name: string }) => x.column_name)).toEqual(
        expect.arrayContaining([
          "instance_id", "market_id", "event_type", "contract_version", "envelope", "occurred_at",
          "delivery_state", "attempt_count", "entitlement_id", "idempotency_key",
        ])
      )
    })

    it("RLS ENABLE + FORCE na outboxie i znaczniku konsumpcji", async () => {
      const r = await admin.raw(
        "SELECT relname, relrowsecurity, relforcerowsecurity FROM pg_class WHERE relname IN ('domain_event_outbox','domain_event_outbox_consumption') ORDER BY relname"
      )
      expect(r.rows).toEqual([
        { relname: "domain_event_outbox", relrowsecurity: true, relforcerowsecurity: true },
        { relname: "domain_event_outbox_consumption", relrowsecurity: true, relforcerowsecurity: true },
      ])
    })

    it("runtime: UPDATE wyłącznie kolumn stanu dostarczenia, bez DELETE", async () => {
      const r = await admin.raw(
        `SELECT has_column_privilege('medusa_store','domain_event_outbox','delivery_state','UPDATE') AS st,
                has_column_privilege('medusa_store','domain_event_outbox','envelope','UPDATE') AS env,
                has_table_privilege('medusa_store','domain_event_outbox','DELETE') AS del`
      )
      expect(r.rows[0]).toEqual({ st: true, env: false, del: false })
    })

    it("append-only: UPDATE treści i DELETE odrzucone (także dla właściciela)", async () => {
      const id = await mutate(connect(), "ent-schema", `${RUN}:schema`)
      await expect(admin.raw("UPDATE domain_event_outbox SET envelope = '{}'::jsonb WHERE outbox_id = ?", [id])).rejects.toThrow(/GP_OUTBOX_APPEND_ONLY/)
      await expect(admin.raw("DELETE FROM domain_event_outbox WHERE outbox_id = ?", [id])).rejects.toThrow(/GP_OUTBOX_APPEND_ONLY/)
      await expect(admin.raw("UPDATE domain_event_outbox SET attempt_count = attempt_count WHERE outbox_id = ?", [id])).resolves.toBeDefined()
    })

    it("RLS: wiersz innego rynku jest niewidoczny dla medusa_store", async () => {
      await mutate(connect(), "ent-rls", `${RUN}:rls`)
      const other = await connect().transaction(async (trx) => {
        await trx.raw("SET LOCAL ROLE medusa_store")
        await trx.raw("SELECT set_config('app.gp_instance_id', ?, true), set_config('app.gp_market_id', 'market-b', true)", [INSTANCE])
        return (await trx.raw("SELECT count(*)::int AS n FROM domain_event_outbox WHERE instance_id = ?", [INSTANCE])).rows[0].n
      })
      expect(other).toBe(0)
    })
  })

  it("KU-80.1 crash po commicie → dostarczenie po restarcie", async () => {
    const proc1 = connect()
    const id = await mutate(proc1, "ent-crash", `${RUN}:crash`, { crashAfterCommit: true })
    await proc1.destroy() // proces pada przed publikacją: przekaźnik nie biegł
    const restarted = connect()
    const published: string[] = []
    const r = await relayOutboxForMarket(hooked(restarted), {
      instanceId: INSTANCE, marketId: MARKET, alarm: async () => undefined,
      publish: async (env) => void published.push(env.idempotency_key),
    })
    expect(r.delivered).toContain(id)
    expect(published).toContain(`${RUN}:crash`)
    expect(await outboxRows("outbox_id = ?", [id])).toEqual([expect.objectContaining({ delivery_state: "delivered", attempt_count: 1 })])
  })

  it("KU-80.2 rollback → 0 wierszy", async () => {
    const id = await mutate(connect(), "ent-rollback", `${RUN}:rollback`, { fail: true })
    expect(await outboxRows("outbox_id = ?", [id])).toEqual([])
    const state = await admin.raw("SELECT count(*)::int AS n FROM story_4_2_state_probe WHERE run_id = ? AND entitlement_id = ?", [RUN, `ent-rollback:${RUN}:rollback`])
    expect(state.rows[0].n).toBe(0)
  })

  it("AC4 kolejność occurred_at per uprawnienie; porażka wstrzymuje kolejne wiersze tego uprawnienia", async () => {
    const k = connect()
    const t = (s: number) => new Date(Date.UTC(2026, 10, 28, 9, 0, s)).toISOString()
    await scoped(k, async (trx) => {
      for (const [ent, key, at] of [["ent-ord-a", "a3", t(3)], ["ent-ord-a", "a1", t(1)], ["ent-ord-a", "a2", t(2)], ["ent-ord-b", "b1", t(5)]] as const) {
        await appendOutboxEvent(trx as unknown as OutboxKnexLike, envelope(ent, `${RUN}:${key}`, at))
      }
    })
    // Wcześniejsze przebiegi tego pliku zostawiły tylko wiersze dostarczone — patrzymy na ent-ord-*.
    const seen: string[] = []
    let failA2 = true
    const r1 = await relayOutboxForMarket(hooked(k), {
      instanceId: INSTANCE, marketId: MARKET, alarm: async () => undefined, backoffBaseMs: 0,
      publish: async (env) => {
        const key = env.idempotency_key.split(":").pop() as string
        if (!env.payload.entitlement_id?.toString().startsWith("ent-ord")) return
        if (key === "a2" && failA2) { failA2 = false; throw new Error("bus_down") }
        seen.push(key)
      },
    })
    expect(seen).toEqual(["a1", "b1"]) // a2 nieudane ⇒ a3 wstrzymane, b1 niezależne
    expect(r1.retried).toEqual([outboxIdOf(INSTANCE, MARKET, `${RUN}:a2`)])
    await relayOutboxForMarket(hooked(k), {
      instanceId: INSTANCE, marketId: MARKET, alarm: async () => undefined, backoffBaseMs: 0,
      now: () => new Date(Date.now() + 1000),
      publish: async (env) => {
        if (String(env.payload.entitlement_id).startsWith("ent-ord")) seen.push(env.idempotency_key.split(":").pop() as string)
      },
    })
    expect(seen).toEqual(["a1", "b1", "a2", "a3"])
  })

  it("KU-80.4 wyczerpanie prób → DLQ + alarm", async () => {
    const k = connect()
    const id = await mutate(k, "ent-dlq", `${RUN}:dlq`)
    const alarms: Array<{ code: string; context: Record<string, unknown> }> = []
    const opts = {
      instanceId: INSTANCE, marketId: MARKET, backoffBaseMs: 0,
      maxAttempts: MUTANT === "no_dlq" ? Number.MAX_SAFE_INTEGER : 2,
      alarm: async (a: { code: string; context: Record<string, unknown> }) => { if (MUTANT !== "no_alarm") alarms.push(a) },
      publish: async (env: EnvelopeV1) => { if (env.payload.entitlement_id === "ent-dlq") throw new Error("bus_down") },
    }
    await relayOutboxForMarket(hooked(k), { ...opts, now: () => new Date(Date.now() + 1000) })
    await relayOutboxForMarket(hooked(k), { ...opts, now: () => new Date(Date.now() + 60_000) })
    expect(await outboxRows("outbox_id = ?", [id])).toEqual([expect.objectContaining({ delivery_state: "dead_lettered", attempt_count: 2 })])
    const dlq = await admin.raw(
      "SELECT source_job, event_id, subject_id, event_class, state FROM mor_policy_dlq_entry WHERE instance_id = ? AND event_id = ?",
      [INSTANCE, id]
    )
    expect(dlq.rows).toEqual([
      { source_job: "domain-event-outbox-relay", event_id: id, subject_id: "ent-dlq", event_class: "unknown_fail_closed", state: "dlq_pending_ops_review" },
    ])
    expect(alarms).toEqual([expect.objectContaining({ code: "GP_OUTBOX_DEAD_LETTERED", context: expect.objectContaining({ failure_id: id }) })])
  })

  it("KU-80.5 podwójne dostarczenie → jeden skutek", async () => {
    const k = connect()
    const id = await mutate(k, "ent-dedup", `${RUN}:dedup`)
    const deliverOnce = () =>
      scoped(k, async (trx) => {
        const effect = (t: OutboxKnexLike) => t.raw("INSERT INTO story_4_2_effect_probe (run_id, outbox_id) VALUES (?, ?)", [RUN, id]).then(() => undefined)
        if (MUTANT === "no_dedup") return effect(trx as unknown as OutboxKnexLike)
        await consumeOutboxEventOnce(trx as unknown as OutboxKnexLike, { consumer: "story-4-2-probe", outbox_id: id, instance_id: INSTANCE, market_id: MARKET }, effect)
      })
    await deliverOnce()
    await deliverOnce()
    const n = await admin.raw("SELECT count(*)::int AS n FROM story_4_2_effect_probe WHERE run_id = ? AND outbox_id = ?", [RUN, id])
    expect(n.rows[0].n).toBe(1)
  })

  describe("fix 4.2 po checkpoincie", () => {
    /** Transakcja w kontekście dowolnego rynku tej samej instancji. */
    function inMarket<T>(k: Knex, market: string, work: (trx: Knex.Transaction) => Promise<T>): Promise<T> {
      return k.transaction(async (trx) => {
        await trx.raw("SET LOCAL ROLE medusa_store")
        await trx.raw("SELECT set_config('app.gp_instance_id', ?, true), set_config('app.gp_market_id', ?, true)", [INSTANCE, market])
        return work(trx)
      })
    }

    it("#8 znacznik konsumpcji rynku B dla wiersza rynku A odrzucony (FK zakresu); konsumpcja A stosuje skutek", async () => {
      const k = connect()
      const id = await mutate(k, "ent-xmarket", `${RUN}:xmarket`)
      const effect = (t: OutboxKnexLike) =>
        t.raw("INSERT INTO story_4_2_effect_probe (run_id, outbox_id) VALUES (?, ?)", [RUN, `x:${id}`]).then(() => undefined)
      await expect(
        inMarket(k, "market-b", (trx) =>
          consumeOutboxEventOnce(trx as unknown as OutboxKnexLike, { consumer: "story-4-2-x", outbox_id: id, instance_id: INSTANCE, market_id: "market-b" }, effect)
        )
      ).rejects.toThrow(/domain_event_outbox_consumption_outbox_scope_fk|foreign key/)
      const r = await scoped(k, (trx) =>
        consumeOutboxEventOnce(trx as unknown as OutboxKnexLike, { consumer: "story-4-2-x", outbox_id: id, instance_id: INSTANCE, market_id: MARKET }, effect)
      )
      expect(r).toEqual({ applied: true })
      const n = await admin.raw("SELECT count(*)::int AS n FROM story_4_2_effect_probe WHERE run_id = ? AND outbox_id = ?", [RUN, `x:${id}`])
      expect(n.rows[0].n).toBe(1)
    })

    it("#5 inna koperta pod tym samym idempotency_key = GP_OUTBOX_IDEMPOTENCY_CONFLICT i cofnięcie zmiany stanu", async () => {
      const k = connect()
      const key = `${RUN}:conflict`
      await mutate(k, "ent-conflict", key)
      const other = { ...envelope("ent-conflict", key, new Date().toISOString()), event_type: "gp.entitlements.entitlement_voided.v1" }
      await expect(
        scoped(k, async (trx) => {
          await trx.raw("INSERT INTO story_4_2_state_probe (run_id, entitlement_id, state) VALUES (?, ?, 'VOIDED')", [RUN, `conflict:${key}`])
          await appendOutboxEvent(trx as unknown as OutboxKnexLike, other)
        })
      ).rejects.toThrow(/GP_OUTBOX_IDEMPOTENCY_CONFLICT/)
      const st = await admin.raw("SELECT count(*)::int AS n FROM story_4_2_state_probe WHERE run_id = ? AND entitlement_id = ?", [RUN, `conflict:${key}`])
      expect(st.rows[0].n).toBe(0)
    })

    it("#19 WITH CHECK: INSERT koperty z market_id innym niż kontekst odrzucony przez RLS", async () => {
      const env = { ...envelope("ent-wc", `${RUN}:wc`, new Date().toISOString()), scope: { instance_id: INSTANCE, market_id: "market-b" } }
      await expect(scoped(connect(), (trx) => appendOutboxEvent(trx as unknown as OutboxKnexLike, env))).rejects.toThrow(/row-level security/)
    })

    it("#16/#6 wiersz terminalny: liczniki zamrożone; DELETE tylko właściciel i tylko terminalny", async () => {
      const k = connect()
      const done = await mutate(k, "ent-term", `${RUN}:term`)
      const pending = await mutate(k, "ent-term-p", `${RUN}:term-p`)
      await relayOutboxForMarket(hooked(k), {
        instanceId: INSTANCE, marketId: MARKET, alarm: async () => undefined,
        publish: async (env) => { if (env.payload.entitlement_id === "ent-term-p") throw new Error("bus_down") },
      })
      expect(await outboxRows("outbox_id = ?", [done])).toEqual([expect.objectContaining({ delivery_state: "delivered" })])
      await expect(admin.raw("UPDATE domain_event_outbox SET attempt_count = 99 WHERE outbox_id = ?", [done])).rejects.toThrow(/GP_OUTBOX_TERMINAL_STATE/)
      await expect(admin.raw("UPDATE domain_event_outbox SET last_error_code = 'x' WHERE outbox_id = ?", [done])).rejects.toThrow(/GP_OUTBOX_TERMINAL_STATE/)
      const asOwner = (sql: string, b: Knex.RawBinding[]) =>
        admin.transaction(async (trx) => {
          await trx.raw("SET LOCAL ROLE gp_runtime_recovery_migrator")
          return (await trx.raw(sql, b)).rowCount as number
        })
      // Wiersz pending: niewidoczny dla polityki retencji (0 usuniętych), a trigger odrzuca bez polityki.
      expect(await asOwner("DELETE FROM domain_event_outbox WHERE outbox_id = ?", [pending])).toBe(0)
      await expect(admin.raw("DELETE FROM domain_event_outbox WHERE outbox_id = ?", [done])).rejects.toThrow(/GP_OUTBOX_APPEND_ONLY/)
      expect(await asOwner("DELETE FROM domain_event_outbox WHERE outbox_id = ?", [done])).toBe(1)
      expect(await outboxRows("outbox_id = ?", [done])).toEqual([])
      expect(await outboxRows("outbox_id = ?", [pending])).toHaveLength(1)
    })

    it("#3/#19 job runDomainEventOutboxRelay pod ZAINSTALOWANYM hookiem RLS (runPerRosterMarket → ALS → acquire) publikuje na szynę", async () => {
      const prevInstance = process.env.GP_INSTANCE_ID
      process.env.GP_INSTANCE_ID = INSTANCE
      const hookedKnex = knexFactory({ client: "pg", connection: process.env.DATABASE_URL as string, pool: { min: 0, max: 2 } })
      opened.push(hookedKnex)
      const logs: string[] = []
      const logger = { info: (m: string) => logs.push(m), warn: (m: string) => logs.push(m), error: (m: string) => logs.push(m), debug: () => undefined }
      installRlsPoolHook(hookedKnex as never, logger)
      const emitted: Array<{ name: string; data: EnvelopeV1 }> = []
      const container = {
        resolve: (key: string) => {
          if (key === "__pg_connection__") return hookedKnex
          if (key === "event_bus") return { emit: async (e: { name: string; data: EnvelopeV1 }) => void emitted.push(e) }
          if (key === "logger") return logger
          if (key === "gp_market_loader") return { listActive: async () => [MARKET] }
          throw new Error(`unexpected resolve(${key})`)
        },
      }
      try {
        const id = await mutate(connect(), "ent-job", `${RUN}:job`)
        const results = await runDomainEventOutboxRelay(container as never, {
          env: { GP_INSTANCE_ID: INSTANCE } as NodeJS.ProcessEnv,
          alarm: async () => undefined,
        })
        expect(results.map((r) => r.market_id)).toEqual([MARKET])
        expect(results[0].delivered).toContain(id)
        expect(emitted.filter((e) => e.data.idempotency_key === `${RUN}:job`)).toEqual([
          { name: "gp.entitlements.entitlement_state_changed.v1", data: expect.objectContaining({ idempotency_key: `${RUN}:job` }) },
        ])
        expect(await outboxRows("outbox_id = ?", [id])).toEqual([expect.objectContaining({ delivery_state: "delivered" })])
        // Kontrola ujemna: ten sam uchwyt BEZ kontekstu rynku = odmowa hooka, nie przebieg bez RLS.
        await expect(relayOutboxForMarket(hookedKnex as unknown as OutboxKnexLike, {
          instanceId: INSTANCE, marketId: MARKET, alarm: async () => undefined, publish: async () => undefined,
        })).rejects.toThrow(/market context|RlsMarketContextRequired|missing_market_context/i)
      } finally {
        if (prevInstance === undefined) delete process.env.GP_INSTANCE_ID
        else process.env.GP_INSTANCE_ID = prevInstance
      }
    })
  })
})
