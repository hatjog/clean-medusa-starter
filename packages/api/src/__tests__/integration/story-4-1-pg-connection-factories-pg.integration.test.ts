/**
 * v1.17.0 Story 4.1 (AD-81, AC3/AC4; fix S1-R5) — fabryki toru pieniądza,
 * sweeper wygaśnięcia i `entitlement-auto-redeem` na REALNYM PostgreSQL
 * (baza `*_test`, profil `test:integration:story-4-1-pg-connection-factories-pg`).
 *
 * Uchwyt bazy to prawdziwy Knex z ZAINSTALOWANYM hookiem RLS (`installRlsPoolHook`),
 * rejestrowany pod `ContainerRegistrationKeys.PG_CONNECTION` — ten sam kształt co
 * w żywym procesie. Kontrola ujemna: fabryka bez kontekstu rynku dostaje odmowę
 * hooka (`RlsMarketContextRequiredError`). Kontrola dodatnia: tick sweepera z
 * kandydatem (populacja >= 1) wygasza wiersz rynku z rosteru pod `medusa_store`,
 * bez odmowy hooka; wiersz rynku spoza rosteru zostaje nietknięty.
 *
 * Granty: jak Story 8.7 — DML dla `medusa_store` tylko na czas suity, cofane
 * dokładnie do migawki sprzed suity. Bez `DATABASE_URL` na `*_test` — SKIP.
 */
import { afterAll, beforeAll, describe, expect, it } from "@jest/globals"
import knexFactory, { type Knex } from "knex"

import {
  installRlsPoolHook,
  RLS_POOL_HOOK_INSTALLED_MARKER,
  RlsMarketContextRequiredError,
} from "../../lib/rls-pool-hook"
import { marketContextStorage } from "../../lib/market-context"
import { MONEY_PATH_PG_CONNECTION_KEY } from "../../lib/rls-connection-source"
import { SystemMarketRosterError } from "../../lib/system-market-roster"
import { createExpireEntitlementOperationFromScope } from "../../modules/voucher/workflows/expire-entitlement"
import {
  createRefundEntitlementOperationFromScope,
  RefundEntitlementNotFoundError,
} from "../../modules/voucher/workflows/refund-entitlement"
import {
  createRedeemEntitlementWorkflowFromScope,
  EntitlementNotFoundError,
} from "../../modules/voucher/workflows/redeem-entitlement"
import entitlementExpirySweeper from "../../jobs/entitlement-expiry-sweeper"
import onBookingConfirmed, { AUTO_REDEEM_DB_PATH_MARKER } from "../../subscribers/entitlement-auto-redeem"

const DATABASE_URL = process.env.DATABASE_URL ?? ""
const isTestDb = /\/[A-Za-z0-9_]*_test(\?|$)/.test(DATABASE_URL)
const maybe = DATABASE_URL && isTestDb ? describe : describe.skip

process.env.GP_INSTANCE_ID = process.env.GP_INSTANCE_ID || "gp-test"

const PRIVS = ["SELECT", "INSERT", "UPDATE", "DELETE"] as const

maybe("Story 4.1 — fabryki PG_CONNECTION pod zainstalowanym hookiem RLS (PG)", () => {
  const RUN = `s41_${Date.now().toString(36)}`
  const MARKET = "bonbeauty"
  const OTHER_MARKET = "bongarden"
  let knex: Knex
  let admin: Knex
  const logs: string[] = []
  const logger = {
    info: (m: string) => logs.push(`info ${m}`),
    warn: (m: string) => logs.push(`warn ${m}`),
    error: (m: string, meta?: unknown) =>
      logs.push(`error ${m} ${meta instanceof Error ? meta.message : meta ? JSON.stringify(meta) : ""}`),
    debug: (m: string) => logs.push(`debug ${m}`),
  }
  const roster = { markets: [MARKET] as string[] }
  const container = {
    resolve: (key: string) => {
      if (key === MONEY_PATH_PG_CONNECTION_KEY) return knex
      if (key === "logger") return logger
      if (key === "gp_market_loader") return { listActive: async () => roster.markets }
      throw new Error(`unexpected resolve(${key})`)
    },
  }
  const denials = () => logs.filter((l) => l.includes("RLS pool hook acquire denied"))
  let grantsBefore: string[] = []
  let schemaUsageBefore = true

  async function seed(
    id: string,
    market: string,
    policy: Record<string, unknown>,
    expiresSql: string,
    type: "VOUCHER_SERVICE" | "VOUCHER_AMOUNT" = "VOUCHER_SERVICE"
  ) {
    // VOUCHER_AMOUNT = jedyny typ w zakresie breakage fabryki wygaśnięcia (saldo + klasyfikacja VAT).
    const amount = type === "VOUCHER_AMOUNT" ? 5000 : null
    const vat = type === "VOUCHER_AMOUNT" ? "MPV" : null
    await admin.raw(
      `INSERT INTO entitlement_instance (id, entitlement_profile_id, entitlement_type, market_id, state, policy_snapshot, expires_at, remaining_amount, vat_classification)
       VALUES (?, ?, ?, ?, 'ISSUED', ?::jsonb, ${expiresSql}, ?, ?)`,
      [id, `${RUN}_prof`, type, market, JSON.stringify(policy), amount, vat]
    )
  }
  async function stateOf(id: string): Promise<string | undefined> {
    const r = await admin.raw("SELECT state FROM entitlement_instance WHERE id = ?", [id])
    return r.rows[0]?.state
  }

  beforeAll(async () => {
    admin = knexFactory({ client: "pg", connection: DATABASE_URL, pool: { min: 0, max: 1 } })
    grantsBefore = await snapshotGrants(admin)
    schemaUsageBefore = await hasSchemaUsage(admin)
    await admin.raw("GRANT USAGE ON SCHEMA public TO medusa_store")
    await admin.raw("GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA public TO medusa_store")
    knex = knexFactory({ client: "pg", connection: DATABASE_URL, pool: { min: 0, max: 4 }, acquireConnectionTimeout: 5_000 })
    installRlsPoolHook(knex as never, logger)
  })

  afterAll(async () => {
    if (admin) {
      await restoreGrants(admin, grantsBefore, schemaUsageBefore)
      for (const t of ["entitlement_state_transition_log", "voucher_event"]) {
        await admin
          .raw(`DELETE FROM ${t} WHERE entitlement_instance_id LIKE ?`, [`${RUN}%`])
          .catch(() => undefined)
      }
      await admin.raw("DELETE FROM entitlement_instance WHERE id LIKE ?", [`${RUN}%`])
      await admin.raw("DELETE FROM voucher WHERE code LIKE ?", [`${RUN}%`]).catch(() => undefined)
    }
    await knex?.destroy()
    await admin?.destroy()
  })

  it("instalacja hooka emituje znacznik związany z procesem (pid) — sygnał uprzęży smoke, nie znacznik wyjątku", () => {
    expect(logs.filter((l) => l === `info ${RLS_POOL_HOOK_INSTALLED_MARKER} pid=${process.pid}`)).toHaveLength(1)
    installRlsPoolHook(knex as never, logger) // idempotentna: drugi raz bez znacznika
    expect(logs.filter((l) => l.includes(RLS_POOL_HOOK_INSTALLED_MARKER))).toHaveLength(1)
  })

  it("kontrola ujemna: fabryka wygaśnięcia BEZ kontekstu rynku dostaje odmowę hooka (to był stan sweepera przed naprawą)", async () => {
    const op = createExpireEntitlementOperationFromScope(container)
    await expect(
      op.expire({ entitlement_id: `${RUN}_none`, voucher_net_minor: undefined, voucher_vat_minor: undefined })
    ).rejects.toBeInstanceOf(RlsMarketContextRequiredError)
  })

  it("fabryki zwrotu i realizacji: bez kontekstu = odmowa hooka; w kontekście rynku — KONKRETNY błąd domeny dla nieistniejącego uprawnienia", async () => {
    const refund = createRefundEntitlementOperationFromScope(container)
    const redeem = createRedeemEntitlementWorkflowFromScope(container)
    // Fix r2 (codex l.116): kontrola dodatnia nie zalicza już DOWOLNEGO błędu ≠ hook
    // (SQL, połączenie, uprawnienia) — wymaga nazwanego błędu domeny „nie ma
    // uprawnienia”, czyli zapytanie przeszło hook I wykonało się na realnym schemacie.
    const calls: Array<[string, () => Promise<unknown>, new (...a: never[]) => Error]> = [
      ["refund", () => refund.refund({ entitlement_id: `${RUN}_none`, refund_id: `${RUN}_rf` } as never), RefundEntitlementNotFoundError],
      ["redeem", () => redeem.redeem({ entitlement_id: `${RUN}_none`, booking_ref: `${RUN}_bk` } as never), EntitlementNotFoundError],
    ]
    for (const [name, call, domainError] of calls) {
      await expect(call()).rejects.toBeInstanceOf(RlsMarketContextRequiredError)
      const inCtx = await marketContextStorage
        .run({ market_id: MARKET, instance_id: process.env.GP_INSTANCE_ID } as never, () => call())
        .then(() => null, (e: unknown) => e)
      expect([name, inCtx instanceof domainError, inCtx instanceof Error ? inCtx.message : inCtx]).toEqual([
        name,
        true,
        expect.stringContaining(`${RUN}_none`),
      ])
    }
  })

  it("kontrola dodatnia AC4 (pod hookiem): tick sweepera z kandydatem przechodzi hook, kandydat rynku z rosteru dochodzi do fabryki wygaśnięcia; rynek spoza rosteru nietknięty", async () => {
    // Most kod → uprawnienie (5.7/5.9): fabryka wygaśnięcia unieważnia kod RAZEM ze stanem.
    await admin.raw(
      `INSERT INTO voucher (code, market_id, seller_id, seller_name, seller_handle, product_title, value_minor, currency_code, status)
       VALUES (?, ?, ?, 's41', 's41', 's41', 5000, 'pln', 'idle')`,
      [`${RUN}_code`, MARKET, `${RUN}_seller`]
    )
    await seed(`${RUN}_exp`, MARKET, { voucher_code: `${RUN}_code` }, "now() - interval '1 day'", "VOUCHER_AMOUNT")
    await seed(`${RUN}_other`, OTHER_MARKET, {}, "now() - interval '1 day'", "VOUCHER_AMOUNT")
    logs.length = 0
    await entitlementExpirySweeper(container as never)
    // Hook RLS przyjął każde połączenie ticka (przed naprawą: odmowa na fazie 1).
    expect(denials()).toEqual([])
    expect(logs.some((l) => /RlsMarketContextRequired|missing_market_context/.test(l))).toBe(false)
    expect(logs.some((l) => /swept entitlements=\d+ skipped=\d+ .*markets=bonbeauty/.test(l))).toBe(true)
    const rowErrors = logs.filter((l) => l.startsWith("error") && l.includes(`${RUN}_exp`))
    // Fix r2: SELECT fabryki wygaśnięcia nie czyta już nieistniejących kolumn
    // `vendor_id`/`location_id` — kandydat MUSI faktycznie przejść ISSUED→EXPIRED.
    expect(rowErrors).toEqual([])
    expect(await stateOf(`${RUN}_exp`)).toBe("EXPIRED")
    const code = await admin.raw("SELECT status FROM voucher WHERE code = ?", [`${RUN}_code`])
    expect(code.rows[0]?.status).not.toBe("idle")
    expect(await stateOf(`${RUN}_other`)).toBe("ISSUED")
    expect(logs.some((l) => l.includes(`${RUN}_other`))).toBe(false)
  })

  it("sweeper z pustym rosterem = nazwana odmowa (SystemMarketRosterError), nie tick bez kontekstu", async () => {
    roster.markets = []
    try {
      await expect(entitlementExpirySweeper(container as never)).rejects.toBeInstanceOf(SystemMarketRosterError)
    } finally {
      roster.markets = [MARKET]
    }
  })

  it("entitlement-auto-redeem: odczyt policy_snapshot pod kontekstem rynku (znacznik db_path found=true), bez odmowy hooka", async () => {
    await seed(`${RUN}_ar`, MARKET, { auto_redeem: { enabled: false } }, "now() + interval '30 days'")
    logs.length = 0
    await onBookingConfirmed({
      event: { name: "gp.booking.appointment_confirmed.v1", data: { entitlement_id: `${RUN}_ar`, booking_ref: `${RUN}_bk` } },
      container,
    } as never)
    expect(denials()).toEqual([])
    expect(logs.some((l) => l.includes(`${AUTO_REDEEM_DB_PATH_MARKER} market_id=${MARKET} entitlement_id=${RUN}_ar found=true`))).toBe(true)
    expect(logs.some((l) => l.includes("could not fetch policy_snapshot"))).toBe(false)
  })
})

async function snapshotGrants(db: Knex): Promise<string[]> {
  const res = await db.raw<{ rows: Array<{ k: string }> }>(
    `SELECT c.relname || ':' || p.priv AS k
       FROM pg_class c
       JOIN pg_namespace n ON n.oid = c.relnamespace
       CROSS JOIN unnest(?::text[]) AS p(priv)
      WHERE n.nspname = 'public' AND c.relkind IN ('r', 'p', 'v', 'm')
        AND has_table_privilege('medusa_store', c.oid, p.priv)
      ORDER BY 1`,
    [PRIVS as unknown as string[]]
  )
  return res.rows.map((r) => r.k)
}

async function hasSchemaUsage(db: Knex): Promise<boolean> {
  const res = await db.raw<{ rows: Array<{ ok: boolean }> }>(
    "SELECT has_schema_privilege('medusa_store', 'public', 'USAGE') AS ok"
  )
  return res.rows[0].ok
}

/** Cofa uprawnienia nadane przez suitę: wszystko, czego nie było w migawce `before`. */
async function restoreGrants(db: Knex, before: string[], schemaUsage: boolean): Promise<void> {
  const keep = new Set(before)
  for (const key of await snapshotGrants(db)) {
    if (keep.has(key)) continue
    const [table, priv] = key.split(":")
    if (!(PRIVS as readonly string[]).includes(priv)) continue
    await db.raw(`REVOKE ${priv} ON TABLE public.?? FROM medusa_store`, [table])
  }
  if (!schemaUsage) await db.raw("REVOKE USAGE ON SCHEMA public FROM medusa_store")
}
