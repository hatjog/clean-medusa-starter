/**
 * Story 1.5 AC2 / DW-15-142 — symulacja kolejności syncu po DROP DB.
 *
 * Plan etapów jest czytany ze ŹRÓDŁA orchestratora: dla każdego bloku
 * `name: "sync-…"` lista entrypointów `invokeStageEntrypoint(gpConfigSync…)`
 * w kolejności wystąpienia. Symulacja wykonuje ten plan na pustej „bazie”:
 *  - `gpConfigSyncVendors` — upsert wierszy `seller` + SPL dla produktów, które
 *    JUŻ są w bazie (brak produktu = `missing_product`, bez zapisu),
 *  - `gpConfigSyncCatalog` — PRAWDZIWE `buildVendorPricingMap` na atrapie `db`,
 *    potem zapis produktów.
 * Miara domknięcia z DW-15-142: 0 ostrzeżeń „lack runtime row” ORAZ niepusty SPL.
 * Na baseline (katalog przed jakimkolwiek przebiegiem sprzedawców) asercja
 * na ostrzeżeniach jest czerwona.
 */
import fs from "node:fs"
import os from "node:os"
import path from "node:path"

import { buildVendorPricingMap } from "../../scripts/gp-config-sync-catalog"

const ORCHESTRATOR = path.resolve(__dirname, "../../scripts/gp-config-sync-orchestrator.ts")

type StagePlan = { name: string; entrypoints: string[] }

export function readStagePlan(source: string): StagePlan[] {
  const starts = [...source.matchAll(/name:\s*"(sync-[a-z0-9-]+)",\s*\r?\n\s*required:/g)]
  return starts.map((match, i) => {
    const from = match.index ?? 0
    const to = i + 1 < starts.length ? starts[i + 1].index ?? source.length : source.length
    const block = source.slice(from, to)
    const entrypoints = [...block.matchAll(/invokeStageEntrypoint\(\s*(gpConfigSync\w+)/g)].map((m) => m[1])
    return { name: match[1], entrypoints }
  })
}

type FakeState = { sellers: Map<string, string>; products: Set<string>; spl: Set<string> }

function fakeDb(state: FakeState, marketId: string) {
  return (table: string) => {
    if (table !== "seller") throw new Error(`unexpected table ${table}`)
    let handles: string[] = []
    let market: string | undefined
    const q: any = {
      select: () => q,
      whereIn: (_c: string, values: string[]) => {
        handles = values
        return q
      },
      whereRaw: (_sql: string, params: string[]) => {
        market = params[0]
        return q
      },
      whereNull: () => q,
      then: (resolve: (rows: unknown[]) => unknown, reject: (e: unknown) => unknown) =>
        Promise.resolve(
          market === marketId
            ? handles.filter((h) => state.sellers.has(h)).map((h) => ({ handle: h, store_status: "active" }))
            : []
        ).then(resolve, reject),
    }
    return q
  }
}

async function simulate(plan: StagePlan[], configPath: string) {
  const state: FakeState = { sellers: new Map(), products: new Set(), spl: new Set() }
  const warnings: string[] = []
  const vendors = [
    { vendor_id: "v-1", slug: "salon-a", products: ["p-1", "p-2"] },
    { vendor_id: "v-2", slug: "salon-b", products: ["p-3"] },
  ]
  const entry: Record<string, () => Promise<void>> = {
    gpConfigSyncVendors: async () => {
      for (const v of vendors) {
        state.sellers.set(v.slug, v.vendor_id)
        for (const p of v.products) if (state.products.has(p)) state.spl.add(`${v.vendor_id}:${p}`)
      }
    },
    gpConfigSyncCatalog: async () => {
      await buildVendorPricingMap(configPath, warnings, fakeDb(state, "m-sim"), "m-sim")
      for (const v of vendors) for (const p of v.products) state.products.add(p)
    },
  }
  for (const stage of plan) {
    for (const ep of stage.entrypoints) await (entry[ep] ?? (async () => undefined))()
  }
  return { state, warnings }
}

describe("orchestrator — kolejność syncu po DROP DB (AC2, DW-15-142)", () => {
  let dir: string
  let configPath: string

  beforeAll(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), "gp-sync-order-"))
    configPath = path.join(dir, "market.yaml")
    fs.writeFileSync(
      configPath,
      [
        "market_id: m-sim",
        "vendors:",
        "  - vendor_id: v-1",
        "    slug: salon-a",
        "    status: active",
        "  - vendor_id: v-2",
        "    slug: salon-b",
        "    status: active",
        "",
      ].join("\n")
    )
  })

  afterAll(() => fs.rmSync(dir, { recursive: true, force: true }))

  it("plan ze źródła jest niepusty i zawiera katalog oraz sprzedawców", () => {
    const plan = readStagePlan(fs.readFileSync(ORCHESTRATOR, "utf8"))
    expect(plan.length).toBeGreaterThanOrEqual(12)
    expect(plan.flatMap((s) => s.entrypoints)).toEqual(
      expect.arrayContaining(["gpConfigSyncCatalog", "gpConfigSyncVendors"])
    )
  })

  it("po DROP DB: 0 linii 'lack runtime row' i niepusty SPL", async () => {
    const plan = readStagePlan(fs.readFileSync(ORCHESTRATOR, "utf8"))
    const { state, warnings } = await simulate(plan, configPath)

    expect(warnings.filter((w) => w.includes("lack runtime row"))).toEqual([])
    expect(state.spl.size).toBe(3)
  })

  it("kontrola ujemna: kolejność baseline (katalog przed sprzedawcami) emituje 'lack runtime row'", async () => {
    const baseline: StagePlan[] = [
      { name: "sync-catalog", entrypoints: ["gpConfigSyncCatalog"] },
      { name: "sync-vendors", entrypoints: ["gpConfigSyncVendors"] },
    ]
    const { warnings } = await simulate(baseline, configPath)
    expect(warnings.filter((w) => w.includes("lack runtime row"))).toHaveLength(1)
  })

  it("kontrola ujemna: sprzedawcy wyłącznie przed katalogiem nie tworzą SPL", async () => {
    const vendorsFirstOnly: StagePlan[] = [
      { name: "sync-vendors", entrypoints: ["gpConfigSyncVendors"] },
      { name: "sync-catalog", entrypoints: ["gpConfigSyncCatalog"] },
    ]
    const { state } = await simulate(vendorsFirstOnly, configPath)
    expect(state.spl.size).toBe(0)
  })
})
