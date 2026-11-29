/**
 * v1.17.0 Story 3.5 AC2 (KU-53.10, AD-53, FR-2 T0) — izolacja porażki rynku
 * w `runPerRosterMarket` i nazwana odmowa startu przy rynku z rejestru
 * instancji bez katalogu w runtime.
 *
 * Czerwony przebieg (evidence/3-5/ku-53-10-red.txt): ten sam plik na
 * `system-market-roster.ts` sprzed 3.5 — rynek 1 rzuca, przebieg się przerywa,
 * rynek 2 nie ma wyniku; brakujący katalog jest cicho pomijany.
 */
import { afterEach, beforeEach, describe, expect, it } from "@jest/globals"
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"

import { _resetRingBuffer, getRingBuffer } from "../alert-emit"
import { marketContextStorage } from "../market-context"
import {
  runPerRosterMarket,
  SYSTEM_ROSTER_MARKET_FAILED_CODE,
  SystemMarketRosterRegistryMismatchError,
} from "../system-market-roster"

const origin = { surface: "job" as const, name: "ku-53-10-probe" }

function containerWithRoster(markets: string[]) {
  return {
    resolve: (key: string) => {
      if (key === "gp_market_loader") return { listActive: async () => markets }
      throw new Error(`not registered: ${key}`)
    },
  }
}

const noLoader = {
  resolve: (key: string) => {
    throw new Error(`not registered: ${key}`)
  },
}

describe("Story 3.5 AC2 — runPerRosterMarket: izolacja porażki rynku (KU-53.10)", () => {
  const env = { ...process.env }
  beforeEach(() => {
    process.env.GP_INSTANCE_ID = "gp-test"
    _resetRingBuffer()
  })
  afterEach(() => {
    process.env = { ...env }
  })

  it("rynek 1 rzuca ⇒ rynek 2 ma wynik, porażka rynku 1 jest nazwanym wynikiem z alarmem", async () => {
    const errors: string[] = []
    const seen: Array<string | undefined> = []
    const outcomes = await runPerRosterMarket(
      containerWithRoster(["market_a", "market_b"]),
      origin,
      { error: (m) => errors.push(m) },
      async (marketId) => {
        seen.push(marketContextStorage.getStore()?.market_id)
        if (marketId === "market_a") throw Object.assign(new Error("boom"), { code: "ECONNRESET" })
        return `done:${marketId}`
      }
    )

    expect(seen).toEqual(["market_a", "market_b"])
    expect(outcomes).toHaveLength(2)
    expect(outcomes[0]).toMatchObject({
      market_id: "market_a",
      status: "failed",
      error_code: SYSTEM_ROSTER_MARKET_FAILED_CODE,
      cause_code: "ECONNRESET",
    })
    expect(outcomes[1]).toEqual({ market_id: "market_b", status: "ok", value: "done:market_b" })
    expect(errors.some((e) => e.includes("market_a"))).toBe(true)
    const alarms = getRingBuffer().filter((a) => a.code === SYSTEM_ROSTER_MARKET_FAILED_CODE)
    expect(alarms).toHaveLength(1)
    expect(alarms[0]).toMatchObject({ severity: "ERROR", context: { market_id: "market_a", name: origin.name } })
  })

  it("wszystkie rynki udane ⇒ brak alarmu porażki", async () => {
    const outcomes = await runPerRosterMarket(
      containerWithRoster(["market_a", "market_b"]),
      origin,
      { error: () => undefined },
      async (marketId) => marketId.length
    )
    expect(outcomes.every((o) => o.status === "ok")).toBe(true)
    expect(getRingBuffer().filter((a) => a.code === SYSTEM_ROSTER_MARKET_FAILED_CODE)).toHaveLength(0)
  })
})

describe("Story 3.5 AC2 — rynek z rejestru instancji bez katalogu w runtime (KU-53.10)", () => {
  const env = { ...process.env }
  let root: string

  function writeInstance(markets: string[], dirs: string[]) {
    const inst = path.join(root, "gp-test")
    mkdirSync(path.join(inst, "markets"), { recursive: true })
    writeFileSync(
      path.join(inst, "instance.yaml"),
      `instance_id: gp-test\nmarkets:\n${markets.map((m) => `  - market_id: ${m}\n    slug: ${m}\n`).join("")}`
    )
    for (const d of dirs) {
      mkdirSync(path.join(inst, "markets", d), { recursive: true })
      writeFileSync(path.join(inst, "markets", d, "market.yaml"), `market_id: ${d}\n`)
    }
  }

  beforeEach(() => {
    root = mkdtempSync(path.join(tmpdir(), "gp-3-5-roster-"))
    process.env.GP_INSTANCE_ID = "gp-test"
    process.env.GP_CONFIG_ROOT = root
    _resetRingBuffer()
  })
  afterEach(() => {
    rmSync(root, { recursive: true, force: true })
    process.env = { ...env }
  })

  it("katalog rynku usunięty z runtime ⇒ nazwana odmowa startu, praca nie rusza", async () => {
    writeInstance(["market_a", "market_b"], ["market_a"])
    const ran: string[] = []
    const errors: string[] = []
    await expect(
      runPerRosterMarket(noLoader, origin, { error: (m) => errors.push(m) }, async (m) => {
        ran.push(m)
      })
    ).rejects.toMatchObject({
      name: "SystemMarketRosterRegistryMismatchError",
      error_code: "GP_SYSTEM_MARKET_ROSTER_REGISTRY_MISMATCH",
      missing: ["market_b"],
    })
    expect(ran).toEqual([])
    expect(errors.some((e) => e.includes("market_b"))).toBe(true)
    expect(getRingBuffer().some((a) => a.code === "GP_SYSTEM_MARKET_ROSTER_REGISTRY_MISMATCH")).toBe(true)
  })

  it("rejestr zgodny z runtime ⇒ przebieg per rynek", async () => {
    writeInstance(["market_a", "market_b"], ["market_a", "market_b"])
    const outcomes = await runPerRosterMarket(noLoader, origin, { error: () => undefined }, async (m) => m)
    expect(outcomes.map((o) => o.market_id)).toEqual(["market_a", "market_b"])
  })

  it("klasa błędu jest eksportowana i niesie kod", () => {
    const e = new SystemMarketRosterRegistryMismatchError(origin, ["x"], "/r/instance.yaml")
    expect(e.error_code).toBe("GP_SYSTEM_MARKET_ROSTER_REGISTRY_MISMATCH")
  })
})
