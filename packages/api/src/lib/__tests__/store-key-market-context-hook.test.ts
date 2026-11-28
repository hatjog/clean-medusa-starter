/**
 * v1.17.0 Story 2.2 (FR-1a, ADR-251 pkt 2 i 4): hak kontekstu rynku /store/*.
 * KU-52.7 (klucz dwóch rynków / kanał bez rynku), KU-52.8 (rozjazd zbiorów),
 * KU-52.13 (bez nagłówka -> 0 odczytów przez wyjątek).
 */
import { AsyncLocalStorage } from "node:async_hooks"

import {
  createStoreKeyMarketContextHook,
  STORE_KEY_REFUSAL_CODES,
  type StoreKeyHookDeps,
} from "../store-key-market-context-hook"
import type { MarketContext } from "../market-context"

type Harness = {
  deps: StoreKeyHookDeps
  reads: string[]
  storage: AsyncLocalStorage<MarketContext>
}

function harness(opts: {
  keyChannels?: Record<string, Array<string | null>>
  channelMarket?: Record<string, string>
  instance?: string | null
} = {}): Harness {
  const reads: string[] = []
  const storage = new AsyncLocalStorage<MarketContext>()
  const keyChannels = opts.keyChannels ?? { pk_a: ["sc_a"] }
  const channelMarket = opts.channelMarket ?? { sc_a: "bonbeauty", sc_b: "testmarketb", sc_a2: "bonbeauty" }
  return {
    reads,
    storage,
    deps: {
      readKeySalesChannels: async (_scope, token) => {
        reads.push(token)
        return (keyChannels[token] ?? []).map((sales_channel_id) => ({ sales_channel_id }))
      },
      ensureMarketMapLoaded: async () => undefined,
      marketOfChannel: (id) => channelMarket[id] ?? null,
      resolveInstanceId: () => (opts.instance === undefined ? "gp-test" : opts.instance),
      runInMarketContext: (ctx, fn) => storage.run(ctx, fn),
    },
  }
}

function request(key?: string) {
  return {
    get: (name: string) => (name === "x-publishable-api-key" ? key : undefined),
    headers: {},
    scope: { resolve: () => ({}) },
  } as any
}

/** Core stand-in: records the market context it ran in and sets the key context. */
function core(h: Harness, channelsAfter?: string[]) {
  const seen: Array<MarketContext | undefined> = []
  const fn = async (req: any, _res: unknown, next: (e?: unknown) => void) => {
    seen.push(h.storage.getStore())
    const key = req.get("x-publishable-api-key")
    if (!key) return next(new Error("core: Publishable API key required"))
    req.publishable_key_context = { key, sales_channel_ids: channelsAfter ?? ["sc_a"] }
    next()
  }
  return { fn, seen }
}

async function run(h: Harness, req: any, coreFn: any) {
  const wrapped = createStoreKeyMarketContextHook(h.deps)(coreFn)
  let nextArg: unknown = "not-called"
  let ctxInNext: MarketContext | undefined
  await wrapped(req, {}, (err?: unknown) => {
    nextArg = err
    ctxInNext = h.storage.getStore()
  })
  return { nextArg: nextArg as any, ctxInNext }
}

describe("Story 2.2 — hak kontekstu rynku /store/* (ADR-251)", () => {
  it("rdzeniowe middleware wykonuje się WEWNĄTRZ marketContextStorage z market_id i instance_id", async () => {
    const h = harness()
    const c = core(h)
    const { nextArg, ctxInNext } = await run(h, request("pk_a"), c.fn)
    expect(nextArg).toBeUndefined()
    expect(c.seen[0]).toEqual({ market_id: "bonbeauty", instance_id: "gp-test", sales_channel_id: "sc_a" })
    // kolejne middleware łańcucha dziedziczą kontekst (nie liczą rynku ponownie)
    expect(ctxInNext?.market_id).toBe("bonbeauty")
  })

  it("KU-52.13 — brak nagłówka: przejście do rdzenia bez odczytu przez wyjątek", async () => {
    const h = harness()
    const c = core(h)
    const { nextArg } = await run(h, request(undefined), c.fn)
    expect(h.reads).toHaveLength(0)
    expect(c.seen).toEqual([undefined])
    expect(String(nextArg)).toContain("Publishable API key required")
  })

  it("KU-52.7 — klucz z kanałami dwóch rynków: odmowa GP_STORE_KEY_MULTI_MARKET, rdzeń niewołany", async () => {
    const h = harness({ keyChannels: { pk_ab: ["sc_a", "sc_b"] } })
    const c = core(h)
    const { nextArg } = await run(h, request("pk_ab"), c.fn)
    expect(nextArg?.gpCode).toBe(STORE_KEY_REFUSAL_CODES.multiMarket)
    expect(c.seen).toHaveLength(0)
  })

  it("klucz z dwoma kanałami tego samego rynku przechodzi", async () => {
    const h = harness({ keyChannels: { pk_aa: ["sc_a", "sc_a2"] } })
    const c = core(h, ["sc_a2", "sc_a"])
    const { nextArg } = await run(h, request("pk_aa"), c.fn)
    expect(nextArg).toBeUndefined()
    expect(c.seen[0]?.market_id).toBe("bonbeauty")
  })

  it("KU-52.7 — kanał bez rynku: odmowa GP_STORE_KEY_CHANNEL_WITHOUT_MARKET", async () => {
    const h = harness({ keyChannels: { pk_x: ["sc_default"] } })
    const c = core(h)
    const { nextArg } = await run(h, request("pk_x"), c.fn)
    expect(nextArg?.gpCode).toBe(STORE_KEY_REFUSAL_CODES.channelWithoutMarket)
    expect(c.seen).toHaveLength(0)
  })

  it("klucz bez kanału: odmowa GP_STORE_KEY_WITHOUT_SALES_CHANNEL", async () => {
    const h = harness({ keyChannels: { pk_n: [null] } })
    const c = core(h)
    const { nextArg } = await run(h, request("pk_n"), c.fn)
    expect(nextArg?.gpCode).toBe(STORE_KEY_REFUSAL_CODES.keyWithoutChannel)
    expect(c.seen).toHaveLength(0)
  })

  it("nieznany klucz: odmowa GP_STORE_KEY_UNKNOWN, nigdy żądanie bez kontekstu", async () => {
    const h = harness()
    const c = core(h)
    const { nextArg } = await run(h, request("pk_unknown"), c.fn)
    expect(nextArg?.gpCode).toBe(STORE_KEY_REFUSAL_CODES.unknownKey)
    expect(c.seen).toHaveLength(0)
  })

  it("brak GP_INSTANCE_ID: odmowa GP_STORE_KEY_INSTANCE_MISSING", async () => {
    const h = harness({ instance: null })
    const c = core(h)
    const { nextArg } = await run(h, request("pk_a"), c.fn)
    expect(nextArg?.gpCode).toBe(STORE_KEY_REFUSAL_CODES.instanceMissing)
    // fix LOW: treść odmowy nie ujawnia nazw zmiennych środowiskowych
    expect(String(nextArg?.message)).not.toMatch(/GP_INSTANCE_ID|process\.env/)
  })

  it("fix LOW — sales_channel_id kontekstu deterministyczny niezależnie od kolejności wierszy SQL", async () => {
    const forward = harness({ keyChannels: { pk_aa: ["sc_a2", "sc_a"] } })
    const backward = harness({ keyChannels: { pk_aa: ["sc_a", "sc_a2"] } })
    const c1 = core(forward, ["sc_a", "sc_a2"])
    const c2 = core(backward, ["sc_a", "sc_a2"])
    await run(forward, request("pk_aa"), c1.fn)
    await run(backward, request("pk_aa"), c2.fn)
    expect(c1.seen[0]?.sales_channel_id).toBe("sc_a")
    expect(c2.seen[0]?.sales_channel_id).toBe("sc_a")
  })

  it("KU-52.8 — zbiór kanałów po rdzeniu różny od zbioru haka: GP_STORE_KEY_CONTEXT_DIVERGED", async () => {
    const h = harness()
    const c = core(h, ["sc_a", "sc_b"])
    const { nextArg } = await run(h, request("pk_a"), c.fn)
    expect(nextArg?.gpCode).toBe(STORE_KEY_REFUSAL_CODES.contextDiverged)
  })

  it("błąd rdzenia (np. klucz odwołany) przechodzi dalej bez zmiany", async () => {
    const h = harness()
    const boom = new Error("A valid publishable key is required to proceed with the request")
    const { nextArg } = await run(h, request("pk_a"), async (_r: any, _s: any, n: any) => n(boom))
    expect(nextArg).toBe(boom)
  })
})

describe("Story 2.8 — hak odmawia przy przeterminowanej mapie (AC-2)", () => {
  it("MarketContextMapStaleError -> odmowa GP_STORE_KEY_MARKET_MAP_STALE, rdzeń nie biegnie", async () => {
    const { MarketContextMapStaleError } = require("../../loaders/market-context-cache")
    const h = harness()
    h.deps.ensureMarketMapLoaded = async () => {
      throw new MarketContextMapStaleError(200_000, 120_000)
    }
    const c = core(h)
    const { nextArg } = await run(h, request("pk_a"), c.fn)
    expect(nextArg?.gpCode).toBe(STORE_KEY_REFUSAL_CODES.marketMapStale)
    expect(c.seen).toHaveLength(0)
  })
})

