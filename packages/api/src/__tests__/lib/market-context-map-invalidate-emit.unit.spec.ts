/**
 * v1.17.0 Story 2.8 fix R-1 (AC-3): nadawca zdarzenia
 * `gp.market_context_map.invalidate` przy zmianie kanał -> rynek.
 */
import {
  createMarketContextMapInvalidateEmitter,
  MARKET_CONTEXT_MAP_INVALIDATE_EVENT,
} from "../../lib/market-context-map-invalidate-emit"
import { applySalesChannelMarketBinding } from "../../lib/sales-channel-market-rebind-guard"

jest.mock("../../loaders/market-context-cache", () => ({
  marketContextCache: { invalidate: jest.fn() },
}))

describe("Story 2.8 R-1 — nadawca gp.market_context_map.invalidate", () => {
  it("przepięcie kanału -> lokalne unieważnienie + zdarzenie na szynie, którego słucha subscriber", async () => {
    const emitted: Array<{ name: string; data: Record<string, unknown> }> = []
    const cache = { invalidate: jest.fn() }
    const emitInvalidate = createMarketContextMapInvalidateEmitter({
      eventBus: { emit: async (m) => void emitted.push(m) },
      cache,
    })
    const d = await applySalesChannelMarketBinding(
      { salesChannelId: "sc_1", fromMarket: "bonbeauty", toMarket: "bonevent" },
      {
        countEntitlements: async () => 0,
        countCarts: async () => 0,
        applyBinding: async () => undefined,
        emitInvalidate,
      },
    )
    expect(d.action).toBe("rebind")
    expect(cache.invalidate).toHaveBeenCalledTimes(1)
    expect(emitted.map((m) => m.name)).toEqual([MARKET_CONTEXT_MAP_INVALIDATE_EVENT])

    // eslint-disable-next-line @typescript-eslint/no-var-requires
    const sub = require("../../subscribers/market-context-cache-invalidate")
    expect(sub.config.event).toContain(emitted[0].name)
  })

  it("brak szyny -> błąd (nie cichy pominięcie), cache lokalny unieważniony", async () => {
    const cache = { invalidate: jest.fn() }
    const emit = createMarketContextMapInvalidateEmitter({ eventBus: undefined, cache })
    await expect(emit()).rejects.toThrow(MARKET_CONTEXT_MAP_INVALIDATE_EVENT)
    expect(cache.invalidate).toHaveBeenCalledTimes(1)
  })

  it("subscriber zdarzenia unieważnia cache instancji, która je odebrała", async () => {
    // eslint-disable-next-line @typescript-eslint/no-var-requires
    const { marketContextCache } = require("../../loaders/market-context-cache")
    // eslint-disable-next-line @typescript-eslint/no-var-requires
    const sub = require("../../subscribers/market-context-cache-invalidate")
    await sub.default({ event: { name: MARKET_CONTEXT_MAP_INVALIDATE_EVENT, data: {} } } as any)
    expect(marketContextCache.invalidate).toHaveBeenCalledTimes(1)
  })
})
