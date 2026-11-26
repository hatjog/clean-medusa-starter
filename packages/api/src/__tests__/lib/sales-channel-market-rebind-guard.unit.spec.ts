/**
 * v1.17.0 Story 2.8 (AC-4): odmowa przepięcia kanału do innego rynku, dopóki
 * kanał ma uprawnienia albo koszyki rynku źródłowego; mapa bez zmian.
 */
import {
  applySalesChannelMarketBinding,
  SALES_CHANNEL_REBIND_REFUSED,
  SalesChannelRebindRefusedError,
} from "../../lib/sales-channel-market-rebind-guard"

function deps(counts: { entitlements: number; carts: number }) {
  const map = new Map<string, string>([["sc_1", "bonbeauty"]])
  const calls = { apply: 0, invalidate: 0 }
  return {
    map,
    calls,
    deps: {
      countEntitlements: async () => counts.entitlements,
      countCarts: async () => counts.carts,
      applyBinding: async (sc: string, m: string) => {
        calls.apply += 1
        map.set(sc, m)
      },
      emitInvalidate: async () => {
        calls.invalidate += 1
      },
    },
  }
}

const input = { salesChannelId: "sc_1", fromMarket: "bonbeauty", toMarket: "bonevent" }

describe("Story 2.8 — odmowa przepięcia kanału (AC-4)", () => {
  it.each([
    ["uprawnienia", { entitlements: 2, carts: 0 }],
    ["koszyki", { entitlements: 0, carts: 3 }],
  ])("kanał z %s rynku źródłowego -> odmowa z kodem, mapa bez zmian", async (_label, counts) => {
    const h = deps(counts)
    const err = await applySalesChannelMarketBinding(input, h.deps).catch((e) => e)
    expect(err).toBeInstanceOf(SalesChannelRebindRefusedError)
    expect(err.gpCode).toBe(SALES_CHANNEL_REBIND_REFUSED)
    expect(h.map.get("sc_1")).toBe("bonbeauty")
    expect(h.calls).toEqual({ apply: 0, invalidate: 0 })
  })

  it("kanał bez uprawnień i koszyków -> przepięcie + zdarzenie unieważnienia", async () => {
    const h = deps({ entitlements: 0, carts: 0 })
    const d = await applySalesChannelMarketBinding(input, h.deps)
    expect(d.action).toBe("rebind")
    expect(h.map.get("sc_1")).toBe("bonevent")
    expect(h.calls).toEqual({ apply: 1, invalidate: 1 })
  })

  it("ten sam rynek -> noop bez zapisu", async () => {
    const h = deps({ entitlements: 5, carts: 5 })
    const d = await applySalesChannelMarketBinding({ ...input, toMarket: "bonbeauty" }, h.deps)
    expect(d.action).toBe("noop")
    expect(h.calls).toEqual({ apply: 0, invalidate: 0 })
  })
})
