/**
 * v1.17.0 Story 5.4 AC5 (DW-15-104, KU-65.4) — workflowy realizacji nie czytają
 * nieistniejących kolumn `vendor_id`/`location_id` z `entitlement_instance`.
 *
 *  - statycznie (zawsze): SQL odczytu uprawnienia w obu workflowach nie wymienia
 *    `vendor_id`/`location_id`; kontrola ujemna — wstrzyknięty odczyt czerwieni.
 *  - na realnej bazie (`GP_STORY_5_4_PG_LIVE=1`, `*_test` gp-test): odczyty
 *    workflowu wykonują się na schemacie (Postgres parsuje kolumny), a ten sam
 *    SELECT z `vendor_id` kończy się 42703 (KU-65.4).
 */
import { afterAll, beforeAll, describe, expect, it } from "@jest/globals"
import { readFileSync } from "node:fs"
import { join } from "node:path"
import knex, { type Knex } from "knex"
import { toKnexPositionalSql } from "../../../lib/knex-positional-sql"
import { PostgresRedeemPartialTx } from "../workflows/redeem-partial-entitlement"

const WORKFLOWS = ["redeem-entitlement.ts", "redeem-partial-entitlement.ts"]
const FORBIDDEN = /\b(vendor_id|location_id)\b/

/** SELECT-y z `entitlement_instance` w kodzie (bez komentarzy). */
function entitlementSelects(source: string): string[] {
  const code = source.replace(/\/\*[\s\S]*?\*\//g, "").replace(/(^|[^:])\/\/.*$/gm, "$1")
  return [...code.matchAll(/`(SELECT[\s\S]*?FROM\s+entitlement_instance[\s\S]*?)`/g)].map((m) => m[1])
}

function schemaViolations(source: string): string[] {
  return entitlementSelects(source).filter((sql) => FORBIDDEN.test(sql.split(/\bFROM\b/)[0]))
}

describe("Story 5.4 AC5 — odczyty workflowów realizacji bez vendor_id/location_id (statycznie)", () => {
  it.each(WORKFLOWS)("%s: SELECT z entitlement_instance nie czyta vendor_id/location_id", (file) => {
    const source = readFileSync(join(__dirname, "..", "workflows", file), "utf8")
    expect(entitlementSelects(source).length).toBeGreaterThan(0)
    expect(schemaViolations(source)).toEqual([])
  })

  it("KU-65.4 (kontrola ujemna): workflow z odczytem vendor_id czerwieni test schematu", () => {
    const mutant = "const q = `SELECT id, state, vendor_id\n FROM entitlement_instance WHERE id = $1`"
    expect(schemaViolations(mutant)).toHaveLength(1)
  })
})

const DATABASE_URL = process.env.DATABASE_URL ?? ""
const LIVE = process.env.GP_STORY_5_4_PG_LIVE === "1" && /_test(\?|$)/.test(DATABASE_URL)
const runLive = LIVE ? describe : describe.skip

runLive("Story 5.4 AC5 KU-65.4 — realny PostgreSQL: schemat entitlement_instance", () => {
  let db: Knex
  let tx: Knex.Transaction
  const client = {
    async query(sql: string, values: readonly unknown[] = []) {
      const q = toKnexPositionalSql(sql, values)
      const result = await tx.raw(q.text, q.bindings as Knex.RawBinding[])
      return { rows: result.rows, rowCount: result.rowCount }
    },
  }
  beforeAll(async () => {
    db = knex({ client: "pg", connection: DATABASE_URL, pool: { min: 0, max: 1 } })
    tx = await db.transaction()
  })
  afterAll(async () => {
    await tx?.rollback().catch(() => undefined)
    await db?.destroy()
  })

  it("odczyty workflowu realizacji wykonują się na realnym schemacie", async () => {
    const pgTx = new PostgresRedeemPartialTx(client as any)
    await expect(pgTx.getEntitlementForUpdate("ent_5_4_absent")).resolves.toBeNull()
    await expect(pgTx.resolveEntitlementsByVoucherCodeForUpdate("CODE-5-4-ABSENT")).resolves.toEqual([])
  })

  it("KU-65.4: ten sam odczyt z vendor_id kończy się 42703", async () => {
    await tx.raw("SAVEPOINT ku_65_4")
    const err = await tx.raw("SELECT id, vendor_id FROM entitlement_instance WHERE id = 'x'").catch((e) => e)
    await tx.raw("ROLLBACK TO SAVEPOINT ku_65_4")
    expect((err as { code?: string }).code).toBe("42703")
  })
})
