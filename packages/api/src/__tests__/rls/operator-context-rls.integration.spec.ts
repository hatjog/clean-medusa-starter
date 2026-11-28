/**
 * v1.17.0 Story 3.2 AC4 + AC5 (AD-78, ADR-268) — operator context on a REAL
 * PostgreSQL (`*_test`, gp-test :55432), profile
 * `test:integration:operator-context-rls` (TEST_TYPE=operator-context-rls-pg).
 *
 *  - AC5: carrier table under ENABLE + FORCE RLS with the template policy
 *    (`gp_create_operator_no_market_policy`, migration 20261128100000) and a
 *    market isolation policy without IS NULL. The operator context (real hook,
 *    real `runInOperatorContext`, verified operatorAuth) reads the own-instance
 *    `no_market` row (KU-78.7) and 0 market / other-instance rows (KU-78.4);
 *    `medusa_store` reads 0 rows without market (KU-78.3); the role has no
 *    BYPASSRLS.
 *  - AC4: scan of `pg_policies` — no market isolation policy contains an
 *    `IS NULL` fallback (KU-78.5); negative control with an injected policy.
 *
 * Without DATABASE_URL on a `*_test` database the suite is SKIPPED — never a
 * false PASS. The suite works in its OWN schema and drops it in `afterAll`.
 * `GP_OPERATOR_READ_PROBE_OUT` = path of the probe JSON read by the harness
 * member `rls-hook-smoke-harness/operator-read-live`.
 */
import fs from "node:fs"
import path from "node:path"
import { afterAll, beforeAll, describe, expect, it } from "@jest/globals"
import knexFactory, { type Knex } from "knex"

import { installRlsPoolHook, runInOperatorContext } from "../../lib/rls-pool-hook"
import { marketContextStorage } from "../../lib/market-context"
import { operatorAuthMiddleware, type OperatorAuthContext } from "../../middlewares/with-operator-auth"

const DATABASE_URL = process.env.DATABASE_URL ?? ""
const isTestDb = /\/[A-Za-z0-9_]*_test(\?|$)/.test(DATABASE_URL)
const maybe = DATABASE_URL && isTestDb ? describe : describe.skip

const TEMPLATE_MIGRATION = path.resolve(
  __dirname,
  "../../../../../../../infra/postgres/migrations/20261128100000-operator-context-no-market-policy-template.sql"
)
const SCHEMA = `gp_s32_${process.pid}`
const TABLE = `${SCHEMA}.operator_carrier`
const INSTANCE = "gp_test"

/**
 * Named, pre-existing exception of KU-78.5 (global promotions, Story 10-5 /
 * 007 `gp_create_market_isolation_policy(..., allow_global => true)`), tracked
 * as DW-15-477 pending the PO decision. Fix S1-R5: the exception is NOT the
 * whole table — it is exactly ONE policy (`public.promotion.market_isolation`)
 * and exactly ONE `metadata->'gp'->>'market_id' IS NULL` term in each of
 * USING / WITH CHECK. Any other IS NULL on promotion (another policy, a second
 * term, a different column) is a violation.
 */
export const KU_78_5_NAMED_EXCEPTIONS = Object.freeze(["public.promotion.market_isolation"])
const GLOBAL_PROMOTION_FALLBACK =
  /\(*\s*metadata\s*->\s*'gp'(?:::text)?\s*\)*\s*->>\s*'market_id'(?:::text)?\s*\)*\s+IS\s+NULL\b/i

type PolicyRow = { schemaname: string; tablename: string; policyname: string; qual: string | null; with_check: string | null }

const IS_NULL = /\bIS\s+NULL\b/i

function exprViolates(expr: string | null, excepted: boolean): boolean {
  if (!expr) return false
  if (!excepted) return IS_NULL.test(expr)
  const hits = expr.match(new RegExp(GLOBAL_PROMOTION_FALLBACK.source, "gi")) ?? []
  if (hits.length > 1) return true
  return IS_NULL.test(expr.replace(GLOBAL_PROMOTION_FALLBACK, ""))
}

export function classifyIsNullFallback(rows: PolicyRow[]): string[] {
  return rows
    .filter((r) => {
      const excepted = KU_78_5_NAMED_EXCEPTIONS.includes(`${r.schemaname}.${r.tablename}.${r.policyname}`)
      return exprViolates(r.qual, excepted) || exprViolates(r.with_check, excepted)
    })
    .map((r) => `${r.schemaname}.${r.tablename}`)
    .sort()
}

export async function scanMarketIsolationIsNullFallback(db: Knex): Promise<string[]> {
  const res = await db.raw<{ rows: PolicyRow[] }>(
    "SELECT schemaname, tablename, policyname, qual, with_check FROM pg_policies WHERE policyname ILIKE '%market_isolation%'"
  )
  return classifyIsNullFallback(res.rows)
}

const PROMO_QUAL =
  "((((metadata -> 'gp'::text) ->> 'market_id'::text) = current_setting('app.gp_market_id'::text, true)) OR (((metadata -> 'gp'::text) ->> 'market_id'::text) IS NULL))"
const promo = (o: Partial<PolicyRow>): PolicyRow => ({
  schemaname: "public", tablename: "promotion", policyname: "market_isolation", qual: PROMO_QUAL, with_check: PROMO_QUAL, ...o,
})

describe("Story 3.2 AC4 KU-78.5 — wyjątek public.promotion jest wąski (bez bazy)", () => {
  it("dokładnie znana polityka globalnych promocji = brak naruszenia", () => {
    expect(classifyIsNullFallback([promo({})])).toEqual([])
  })
  it("inna polityka na promotion z IS NULL = naruszenie", () => {
    expect(classifyIsNullFallback([promo({ policyname: "market_isolation_extra" })])).toEqual(["public.promotion"])
  })
  it("drugi człon IS NULL w znanej polityce = naruszenie", () => {
    expect(classifyIsNullFallback([promo({ qual: `${PROMO_QUAL} OR (market_id IS NULL)` })])).toEqual(["public.promotion"])
    expect(classifyIsNullFallback([promo({ with_check: `${PROMO_QUAL} OR ${PROMO_QUAL}` })])).toEqual(["public.promotion"])
  })
  it("IS NULL na innej kolumnie w znanej polityce = naruszenie", () => {
    expect(classifyIsNullFallback([promo({ with_check: "(instance_id IS NULL)" })])).toEqual(["public.promotion"])
  })
})

async function verifiedOperatorAuth(actorId: string): Promise<OperatorAuthContext> {
  const req: Record<string, unknown> = { auth_context: { actor_id: actorId, actor_type: "user" }, scope: { resolve: () => ({}) } }
  await operatorAuthMiddleware(req as never, {} as never, () => undefined)
  return req.operatorAuth as OperatorAuthContext
}

maybe("Story 3.2 — kontekst operatorski pod FORCE RLS (PG *_test)", () => {
  let admin: Knex
  let hooked: Knex
  const probe: Record<string, unknown> = {
    story: "3.2",
    database: DATABASE_URL.replace(/^.*\//, "").replace(/\?.*$/, ""),
    // fix S1-R5: nonce set by the harness member operator-read-live — pins the probe to its live run
    run_nonce: process.env.GP_OPERATOR_READ_PROBE_NONCE ?? null,
  }

  beforeAll(async () => {
    admin = knexFactory({ client: "pg", connection: DATABASE_URL, pool: { min: 0, max: 2 } })
    await admin.raw(fs.readFileSync(TEMPLATE_MIGRATION, "utf8"))
    await admin.raw(`DROP SCHEMA IF EXISTS ${SCHEMA} CASCADE`)
    await admin.raw(`CREATE SCHEMA ${SCHEMA}`)
    await admin.raw(
      `CREATE TABLE ${TABLE} (id text PRIMARY KEY, market_id text NULL, instance_id text NOT NULL, label text NOT NULL)`
    )
    await admin.raw(`GRANT USAGE ON SCHEMA ${SCHEMA} TO medusa_store, medusa_market_ops`)
    await admin.raw(`GRANT SELECT ON ${TABLE} TO medusa_store, medusa_market_ops`)
    // market isolation exactly as 003 (no IS NULL fallback), then the operator template
    await admin.raw(`ALTER TABLE ${TABLE} ENABLE ROW LEVEL SECURITY`)
    await admin.raw(`ALTER TABLE ${TABLE} FORCE ROW LEVEL SECURITY`)
    await admin.raw(
      `CREATE POLICY market_isolation ON ${TABLE} USING (market_id = current_setting('app.gp_market_id', true))`
    )
    await admin.raw(`SELECT gp_create_operator_no_market_policy('${TABLE}'::regclass)`)
    await admin.raw(
      `INSERT INTO ${TABLE} (id, market_id, instance_id, label) VALUES
        ('row_no_market_own', NULL, '${INSTANCE}', 'no_market'),
        ('row_market', 'bonbeauty', '${INSTANCE}', 'market'),
        ('row_no_market_other', NULL, 'gp_other', 'other_instance')`
    )
    hooked = knexFactory({ client: "pg", connection: DATABASE_URL, pool: { min: 0, max: 2 } })
    installRlsPoolHook(hooked as never)
  })

  afterAll(async () => {
    await admin?.raw(`DROP SCHEMA IF EXISTS ${SCHEMA} CASCADE`)
    await hooked?.destroy()
    await admin?.destroy()
    const out = process.env.GP_OPERATOR_READ_PROBE_OUT
    if (out) fs.writeFileSync(out, JSON.stringify(probe, null, 2) + "\n")
  })

  it("AC5 KU-78.7 + KU-78.4: operator czyta wiersz no_market swojej instancji i 0 wierszy rynku/innej instancji", async () => {
    const auth = await verifiedOperatorAuth("user_01S32OPERATOR")
    const audit: unknown[] = []
    const rows = await runInOperatorContext(
      { operatorAuth: auth, route: "GET /admin/operator/inbox", instanceId: INSTANCE, audit: (e) => { audit.push(e) } },
      async () =>
        (await hooked.raw<{ rows: Array<{ id: string; who: string; actor: string }> }>(
          `SELECT id, current_user AS who, current_setting('app.gp_actor_id', true) AS actor FROM ${TABLE} ORDER BY id`
        )).rows
    )
    probe.operator_rows = rows.map((r) => r.id)
    probe.operator_role = rows[0]?.who ?? null
    probe.operator_audit_entries = audit.length
    expect(rows.map((r) => r.id)).toEqual(["row_no_market_own"])
    expect(rows[0]).toMatchObject({ who: "medusa_market_ops", actor: "user_01S32OPERATOR" })
    expect(audit).toHaveLength(1)
  })

  it("AC5 KU-78.3: medusa_store w kontekście rynku czyta 0 wierszy bez rynku", async () => {
    const rows = await marketContextStorage.run({ market_id: "bonbeauty", instance_id: INSTANCE }, async () =>
      (await hooked.raw<{ rows: Array<{ id: string; who: string }> }>(
        `SELECT id, current_user AS who FROM ${TABLE} ORDER BY id`
      )).rows
    )
    probe.store_rows = rows.map((r) => r.id)
    expect(rows.map((r) => r.id)).toEqual(["row_market"])
    expect(rows[0].who).toBe("medusa_store")
  })

  it("AC5: rola kontekstu operatorskiego nie ma BYPASSRLS; tabela pod FORCE RLS", async () => {
    const role = await admin.raw<{ rows: Array<{ rolbypassrls: boolean; rolsuper: boolean }> }>(
      "SELECT rolbypassrls, rolsuper FROM pg_roles WHERE rolname = 'medusa_market_ops'"
    )
    const force = await admin.raw<{ rows: Array<{ relforcerowsecurity: boolean; relrowsecurity: boolean }> }>(
      `SELECT relrowsecurity, relforcerowsecurity FROM pg_class WHERE oid = '${TABLE}'::regclass`
    )
    probe.operator_bypassrls = role.rows[0]?.rolbypassrls ?? null
    probe.force_rls = force.rows[0]?.relforcerowsecurity ?? null
    expect(role.rows[0]).toEqual({ rolbypassrls: false, rolsuper: false })
    expect(force.rows[0]).toEqual({ relrowsecurity: true, relforcerowsecurity: true })
  })

  it("AC3: polityka operatorska na tabeli = predykat szablonu, rola medusa_market_ops", async () => {
    const res = await admin.raw<{ rows: Array<{ roles: string[] | string; qual: string }> }>(
      `SELECT roles, qual FROM pg_policies WHERE schemaname = '${SCHEMA}' AND tablename = 'operator_carrier' AND policyname = 'operator_no_market'`
    )
    expect(res.rows).toHaveLength(1)
    expect(String(res.rows[0].roles)).toContain("medusa_market_ops")
    expect(res.rows[0].qual).toMatch(/market_id IS NULL/)
    expect(res.rows[0].qual).toMatch(/app\.gp_instance_id/)
    expect(res.rows[0].qual).toMatch(/app\.gp_operator_scope/)
  })

  it("AC4 KU-78.5: żadna polityka izolacji rynku nie ma fallbacku IS NULL (poza nazwanymi wyjątkami)", async () => {
    const found = await scanMarketIsolationIsNullFallback(admin)
    probe.ku_78_5_violations = found
    expect(found).toEqual([])
  })

  it("AC4 KU-78.5 kontrola ujemna: wstrzyknięta polityka `OR market_id IS NULL` jest wykryta", async () => {
    await admin.raw(`CREATE TABLE ${SCHEMA}.injected (id text, market_id text)`)
    await admin.raw(
      `CREATE POLICY market_isolation ON ${SCHEMA}.injected USING (market_id = current_setting('app.gp_market_id', true) OR market_id IS NULL)`
    )
    const found = await scanMarketIsolationIsNullFallback(admin)
    await admin.raw(`DROP TABLE ${SCHEMA}.injected`)
    probe.ku_78_5_negative_control = found
    expect(found).toEqual([`${SCHEMA}.injected`])
  })
})
