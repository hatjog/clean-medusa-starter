/** Story 3.7 AC2, PO 59(a): pierwszy HTTP admin i pierwszy job po realnym boocie. */
import { runBootProbe, saveBootReports } from "./rls-hook-boot/run-probe"

jest.setTimeout(150_000)
afterAll(saveBootReports)

it("AC2: pierwszy admin i job bez store — medusa_store, jawny rynek i izolacja bonbeauty/testmarketb", () => {
  const report = runBootProbe("start", ["--scenario", "first-admin-job"], {
    // PO pkt 59(a): retire flagi należy do 3.8, dowód 3.7 ustawia flagę jawnie.
    GP_ADMIN_CORE_MARKET_CONTEXT_ENABLED: "1",
  })
  expect(report.verdict).toBe("PASS")
  expect(report.before_http).toBe(true)
  expect(report.installed).toBe(true)
  expect(report.admin.first).toEqual({ status: 200, body: {
    current_user: "medusa_store", market_id: "bonbeauty", rows: [{ id: "own-a", market_id: "bonbeauty" }],
  } })
  expect(report.admin.foreign).toEqual({ status: 200, body: { current_user: "medusa_store", market_id: "bonbeauty", rows: [] } })
  expect(report.admin.other_market).toEqual({ status: 200, body: {
    current_user: "medusa_store", market_id: "testmarketb", rows: [{ id: "foreign-b", market_id: "testmarketb" }],
  } })
  expect(report.admin.missing_header.status).toBe(400)
  expect(report.admin.missing_header.body.code).toBe("ADMIN_MARKET_HEADER_REQUIRED")
  expect(report.job.map((row: any) => ({ status: row.status, market: row.market_id,
    user: row.value.current_user, context: row.value.market_id, rows: row.value.rows }))).toEqual([
    { status: "ok", market: "bonbeauty", user: "medusa_store", context: "bonbeauty", rows: [{ id: "own-a", market_id: "bonbeauty" }] },
    { status: "ok", market: "testmarketb", user: "medusa_store", context: "testmarketb", rows: [{ id: "foreign-b", market_id: "testmarketb" }] },
  ])
  expect(report.unscoped_control).toHaveLength(2)
  expect(report.contextless_acquire_denied).toBe(true)
})
