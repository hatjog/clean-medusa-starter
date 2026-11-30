import path from "node:path"
import { AbstractEventBusModuleService } from "@medusajs/framework/utils"
import { beginClosedCoreSubscriberFilter } from "../closed-core-subscribers"
import { closedCoreRoutes } from "../../../api/middlewares/closed-core"
import { SubscriberLoader } from "@medusajs/framework/subscribers"
import { container } from "@medusajs/framework"
import { asValue } from "@medusajs/framework/awilix"
import { Modules } from "@medusajs/framework/utils"
import knex from "knex"
import { installRlsPoolHook, _resetRlsPoolHook, isRlsPoolHookInstalled } from "../../rls-pool-hook"

const medusa = path.dirname(require.resolve("@medusajs/medusa/package.json"))
const mercur = path.dirname(require.resolve("@mercurjs/core/package.json"))
const configs = [
  require(path.join(medusa, "dist/subscribers/configurable-notifications.js")).config,
  require(path.join(mercur, ".medusa/server/src/subscribers/payout-webhook.js")).config,
]

function bus(mode: string) {
  // Natywna mapa i subscribe/unsubscribe, bez klienta Redis ani połączeń PG.
  return new (AbstractEventBusModuleService as any)({}, {}, { worker_mode: mode })
}

describe("ADR-276 KU-79.11: filtr rejestracji F2", () => {
  beforeEach(() => _resetRlsPoolHook())
  afterEach(() => _resetRlsPoolHook())
  it.each(["shared", "server", "worker"])("odrzuca dokładnie pary rdzenia w trybie %s", mode => {
    const db = knex({ client: "pg" })
    installRlsPoolHook(db)
    expect(isRlsPoolHookInstalled(db)).toBe(true)
    const eventBus = bus(mode)
    const original = eventBus.subscribe
    const filter = beginClosedCoreSubscriberFilter(eventBus)
    const handler = jest.fn()
    container.register({ [Modules.EVENT_BUS]: asValue(eventBus), logger: asValue({ debug: jest.fn(), warn: jest.fn() }) })
    const loader = new SubscriberLoader([], {}, container)
    for (const config of configs) {
      // Ta sama ścieżka co subscribersLoader rdzenia, włącznie z subscriberId.
      ;(loader as any).createSubscriber({ fileName: "native-core.js", config, handler })
    }
    eventBus.subscribe("order.created", handler, { subscriberId: "gp-order-handler" })
    eventBus.subscribe("other.event", handler, { subscriberId: "payout-webhook-handler" })
    const result = filter.finish()
    expect(result.rejected).toHaveLength(2)
    expect(eventBus.subscribe).toBe(original)
    expect(eventBus.eventToSubscribersMap.has("payout.webhook_received")).toBe(false)
    expect(eventBus.eventToSubscribersMap.get("order.created").map((s: any) => s.id)).toEqual(["gp-order-handler"])
    expect(eventBus.eventToSubscribersMap.get("other.event")).toHaveLength(1)
    expect(() => filter.finish()).toThrow("GP_CORE_SUBSCRIBER_FILTER_REFUSED")
  })

  it("odmawia przy brakującej parze, duplikacie, wcześniejszym wpisie i drugim filtrze", () => {
    const b = bus("shared")
    const original = b.subscribe
    const f = beginClosedCoreSubscriberFilter(b)
    expect(() => beginClosedCoreSubscriberFilter(b)).toThrow("GP_CORE_SUBSCRIBER_FILTER_REFUSED")
    expect(() => f.finish()).toThrow("GP_CORE_SUBSCRIBER_FILTER_REFUSED")
    expect(b.subscribe).toBe(original)
    const g = beginClosedCoreSubscriberFilter(b)
    for (const c of configs) for (const e of [c.event].flat()) b.subscribe(e, () => {}, c.context)
    b.subscribe("payout.webhook_received", () => {}, configs[1].context)
    expect(() => g.finish()).toThrow("GP_CORE_SUBSCRIBER_FILTER_REFUSED")
    b.subscribe("payout.webhook_received", () => {}, configs[1].context)
    expect(() => beginClosedCoreSubscriberFilter(b)).toThrow("GP_CORE_SUBSCRIBER_FILTER_REFUSED")
  })

  it("abort przy błędzie loadera przywraca metodę bez udawania pełnej rejestracji", () => {
    const b = bus("server")
    const original = b.subscribe
    const f = beginClosedCoreSubscriberFilter(b)
    f.abort()
    expect(b.subscribe).toBe(original)
    expect(() => f.finish()).toThrow("GP_CORE_SUBSCRIBER_FILTER_REFUSED")
  })

  it("mutant unsubscribe pozostawia martwy subscriber w server", () => {
    const db = knex({ client: "pg" })
    installRlsPoolHook(db)
    expect(isRlsPoolHookInstalled(db)).toBe(true)
    const b = bus("server")
    const fn = () => {}
    b.subscribe("payout.webhook_received", fn, configs[1].context)
    b.unsubscribe("payout.webhook_received", fn, configs[1].context)
    expect(b.eventToSubscribersMap.get("payout.webhook_received")).toHaveLength(1)
  })

  it("dokładny POST /hooks/payout kończy 404 przed natywną emisją Redis", async () => {
    _resetRlsPoolHook()
    const db = knex({ client: "pg" })
    const acquire = jest.fn()
    db.client.acquireConnection = acquire
    installRlsPoolHook(db)
    expect(closedCoreRoutes.routes).toHaveLength(1)
    const route = closedCoreRoutes.routes[0]
    expect(route.matcher).toBe("/hooks/payout")
    expect(route.method).toEqual(["POST"])
    const emit = jest.fn()
    const next = jest.fn()
    const res = { status: jest.fn().mockReturnThis(), json: jest.fn() }
    await route.middlewares[0]({ scope: { resolve: () => ({ emit }) } } as never, res as never, next)
    expect(res.status).toHaveBeenCalledWith(404)
    expect(res.json).toHaveBeenCalledWith(expect.objectContaining({ code: "GP_PAYOUT_WEBHOOK_DISABLED" }))
    expect(next).not.toHaveBeenCalled()
    expect(emit).not.toHaveBeenCalled()
    expect(acquire).not.toHaveBeenCalled()
    const { CLASS_ROUTE_MODULES } = require("../../../api/middlewares/classes")
    expect(CLASS_ROUTE_MODULES).toContain(closedCoreRoutes)
    _resetRlsPoolHook()
  })
})
