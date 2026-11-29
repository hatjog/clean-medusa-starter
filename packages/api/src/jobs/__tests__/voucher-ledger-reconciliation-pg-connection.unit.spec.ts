/**
 * v1.17.0 Story 3.6 (AD-53 pkt 6, AD-81, ADR-252, DW-15-382) — job reconciliation
 * rozwiązuje uchwyt bazy WYŁĄCZNIE przez PG_CONNECTION i wykonuje się pod
 * `runInSystemMarketContext` (per rynek rosteru), nie na własnej `pg.Pool`.
 */
import { describe, it, expect, beforeEach, afterEach } from "@jest/globals"

import voucherLedgerReconciliationJob from "../voucher-ledger-reconciliation"
import { marketContextStorage } from "../../lib/market-context"
import { isRlsPoolHookInstalled } from "../../lib/rls-pool-hook"

const logger = { info: () => undefined, warn: () => undefined, error: () => undefined }

function container(registrations: Record<string, unknown>) {
  return {
    resolve: (key: string) => {
      if (key in registrations) return registrations[key]
      throw new Error(`not registered: ${key}`)
    },
  }
}

describe("Story 3.6 — voucher-ledger-reconciliation na PG_CONNECTION", () => {
  const env = { ...process.env }
  beforeEach(() => {
    process.env.GP_INSTANCE_ID = "gp-test"
    delete process.env.DATABASE_URL
  })
  afterEach(() => {
    process.env = { ...env }
  })

  it("każde zapytanie idzie przez PG_CONNECTION w kontekście rynku rosteru", async () => {
    const seen: Array<{ sql: string; market: string | undefined }> = []
    let active = false
    let acquires = 0
    const releases: string[] = []
    const pgConnection = Object.assign(() => undefined, {
      client: {
        acquireConnection: async () => {
          expect(active).toBe(false)
          active = true
          acquires += 1
          return {
            query: async (sql: string) => {
              if (!active) throw new Error("query after release")
              seen.push({ sql, market: marketContextStorage.getStore()?.market_id })
              return { rows: [], rowCount: 0 }
            },
          }
        },
        releaseConnection: async () => {
          expect(active).toBe(true)
          releases.push(seen[seen.length - 1].sql)
          active = false
        },
      },
    })
    const snapshots = { loadSnapshot: async () => null }
    await voucherLedgerReconciliationJob(
      container({
        logger,
        voucherLedgerSnapshotSource: snapshots,
        __pg_connection__: pgConnection,
        gp_market_loader: { listActive: async () => ["bonbeauty", "mercur"] },
      }) as never,
    )
    expect(seen.length).toBeGreaterThan(0)
    expect(seen.every((s) => s.market === "bonbeauty" || s.market === "mercur")).toBe(true)
    expect(new Set(seen.map((s) => s.market))).toEqual(new Set(["bonbeauty", "mercur"]))
    expect(typeof pgConnection).toBe("function")
    expect(isRlsPoolHookInstalled(pgConnection as never)).toBe(false)
    for (const market of ["bonbeauty", "mercur"]) {
      const queries = seen.filter((s) => s.market === market).map((s) => s.sql)
      const firstSelect = queries.findIndex((sql) => sql.includes("SELECT pe."))
      expect(firstSelect).toBeGreaterThan(0)
      expect(queries.indexOf("SET ROLE medusa_store")).toBeLessThan(firstSelect)
      expect(queries.findIndex((sql) => sql.includes("set_config('app.gp_market_id'"))).toBeGreaterThan(-1)
      expect(queries.slice(-3)).toEqual(["RESET app.gp_market_id", "RESET app.gp_instance_id", "RESET ROLE"])
    }
    expect(acquires).toBe(2)
    expect(releases).toEqual(["RESET ROLE", "RESET ROLE"])
    const raw = await pgConnection.client.acquireConnection()
    await raw.query("SELECT 1")
    await pgConnection.client.releaseConnection()
  })

  it("brak PG_CONNECTION = nazwany błąd (NFR-4), nie fallback na DATABASE_URL", async () => {
    process.env.DATABASE_URL = "postgres://u@127.0.0.1:1/never"
    await expect(
      voucherLedgerReconciliationJob(
        container({
          logger,
          voucherLedgerSnapshotSource: { listLedgerEvents: async () => [] },
        }) as never,
      ),
    ).rejects.toMatchObject({ name: "MoneyPathPgConnectionError" })
  })
})
