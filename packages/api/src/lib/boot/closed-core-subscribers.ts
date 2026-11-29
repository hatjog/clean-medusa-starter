/** ADR-276 P2: filtr F2, obejmujący wyłącznie czas subscribersLoader.
 * Wywołanie w łatce loaderów (F2) dostarcza r7. Nie używać unsubscribe:
 * w trybie server nie usuwa on niczego z mapy natywnego event bus.
 */
export const CLOSED_CORE_SUBSCRIBERS = Object.freeze([
  { subscriberId: "payout-webhook-handler", event: "payout.webhook_received" },
  { subscriberId: "configurable-notifications-handler", event: "order.created" },
] as const)

type Subscriber = (...args: any[]) => any
type Context = { subscriberId?: string; [key: string]: unknown }
type EventBus = {
  subscribe: (event: string | symbol, handler: Subscriber, context?: Context) => unknown
  readonly eventToSubscribersMap: Map<string, Array<{ id: string }>>
}
const active = new WeakSet<object>()
const key = (id: string | undefined, event: string) => `${id ?? ""}:${event}`
const closed = new Set(CLOSED_CORE_SUBSCRIBERS.map(p => key(p.subscriberId, p.event)))
const refused = () => new Error("GP_CORE_SUBSCRIBER_FILTER_REFUSED: expected exactly the two ADR-276 registration rejections")

export function beginClosedCoreSubscriberFilter(bus: EventBus) {
  if (active.has(bus) || !(bus.eventToSubscribersMap instanceof Map)) throw refused()
  const assertAbsent = () => {
    for (const p of CLOSED_CORE_SUBSCRIBERS) {
      if (bus.eventToSubscribersMap.get(p.event)?.some(s => s.id === p.subscriberId)) throw refused()
    }
  }
  assertAbsent()
  const original = bus.subscribe
  const ownDescriptor = Object.getOwnPropertyDescriptor(bus, "subscribe")
  const rejected: Array<{ subscriberId: string; event: string }> = []
  const filtered: EventBus["subscribe"] = function(event, handler, context) {
    const name = event.toString()
    if (closed.has(key(context?.subscriberId, name))) {
      rejected.push({ subscriberId: context!.subscriberId!, event: name })
      return this
    }
    return original.call(this, event, handler, context)
  }
  active.add(bus)
  bus.subscribe = filtered
  let finished = false
  function restore() {
    if (finished) throw refused()
    finished = true
    active.delete(bus)
    const intact = bus.subscribe === filtered
    if (ownDescriptor) Object.defineProperty(bus, "subscribe", ownDescriptor)
    else delete (bus as Partial<EventBus>).subscribe
    if (!intact) throw refused()
  }
  return {
    finish() {
      restore()
      if (rejected.length !== 2 || new Set(rejected.map(p => key(p.subscriberId, p.event))).size !== 2) throw refused()
      assertAbsent()
      return { rejected: rejected.map(p => ({ ...p })) }
    },
    // W finally loadera przy odrzuceniu: odtworzyć metodę i propagować błąd bootu.
    abort() { restore() },
  }
}
