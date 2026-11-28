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
    const pgConnection = {
      client: {
        acquireConnection: async () => ({
          query: async (sql: string) => {
            seen.push({ sql, market: marketContextStorage.getStore()?.market_id })
            return { rows: [], rowCount: 0 }
          },
        }),
        releaseConnection: async () => undefined,
      },
    }
    const snapshots = { listLedgerEvents: async () => [], getLedgerSnapshot: async () => [] }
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
    // Fix S1-R6: hook zainstalowany przez job (proces bez HTTP) — rola i GUC na połączeniu.
    expect(isRlsPoolHookInstalled(pgConnection as never)).toBe(true)
    expect(seen.some((s) => /SET ROLE medusa_store/.test(s.sql))).toBe(true)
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
