/**
 * cart-completion-authorization-guard.test.ts — v1.15.0 Story 3.5, review-fix
 * cyklu 1 (FR-6c, NFR-3, AD-22; AC4 pozycja 4 — EC-43).
 *
 * Dowód Z WYKONANIA: każdy przypadek przepuszcza REALNY middleware przez
 * REALNE zakończenie odpowiedzi (`res.emit("finish")`) i sprawdza TREŚĆ tego,
 * co powstało w rejestrze — nie obecność pliku ani `rowCount > 0`.
 *
 * Kontrola negatywna: zdjęcie `reportUnreversedAuthorizations` z middleware'u
 * MUSI wywalić ten plik na czerwono.
 */
import { describe, it, expect, beforeEach } from "@jest/globals"
import { EventEmitter } from "node:events"

import {
  CART_COMPLETION_ALARM_SOURCE,
  cartCompletionAlarmDeps,
  cartCompletionAuthorizationGuardMiddleware,
} from "../cart-completion-authorization-guard"

// Story 4.2: writer rejestru bierze `instance_id` wyłącznie z GP_INSTANCE_ID (fail-closed).
process.env.GP_INSTANCE_ID = process.env.GP_INSTANCE_ID || "gp-test"
import { getRingBuffer, _resetRingBuffer } from "../../../lib/alert-emit"
import { COMPENSATION_FAILURE_ALERT_CODE } from "../../../lib/payment/money-path-compensation-registry"
import {
  CART_COMPLETION_DELIVERY_PATH,
  UNREVERSED_AUTHORIZATION_FAILURE_CODE,
} from "../../../lib/payment/cart-completion-authorization-guard"

const CART_ID = "cart_ec43"

type RegistryRow = Record<string, unknown>

function makeHarness(options: {
  /** Wiersze zwracane przez detekcję nieodwróconego obciążenia. */
  unreversed: Array<Record<string, unknown>>
  /** Sterownik Knexa niedostępny ⇒ guard nie ma czym sprawdzić. */
  noPg?: boolean
  poolMax?: number
  probeError?: boolean
  failAcquire?: number
}) {
  const registry: RegistryRow[] = []
  const alertRows: RegistryRow[] = []
  const alertUpdates: RegistryRow[] = []
  const errors: string[] = []
  const pool = { active: 0, peak: 0, acquired: 0, released: 0, rejected: 0 }

  const client = {
    query: async (sql: string, values: ReadonlyArray<unknown> = []) => {
      if (/FROM cart_payment_collection/i.test(sql)) {
        expect(values[0]).toBe(CART_ID)
        if (options.probeError) throw new Error("probe_query_failed")
        return { rows: options.unreversed, rowCount: options.unreversed.length }
      }
      if (/INSERT INTO money_path_compensation_failure/i.test(sql)) {
        const row = {
          failure_id: values[0],
          market_id: values[1],
          compensation_kind: values[2],
          delivery_path: values[3],
          stripe_event_id: values[4],
          payment_intent_id: values[5],
          order_id: values[6] ?? null,
          failure_code: values[8],
          failure_detail: values[9],
          attempt_count: 1,
        }
        registry.push(row)
        return { rows: [row], rowCount: 1 }
      }
      // Story 8.3: wiersz alarmu 8.1 (`alert_delivery`) i zapis wyniku próby.
      if (/INSERT INTO alert_delivery/i.test(sql)) {
        if (alertRows.some((r) => r.alert_id === values[0])) return { rows: [], rowCount: 0 }
        alertRows.push({ alert_id: values[0], source: values[1], market_key: values[2], dedup_key: values[3], alert_code: values[5], severity: values[6], payload: JSON.parse(String(values[7])) })
        return { rows: [{ alert_id: values[0] }], rowCount: 1 }
      }
      if (/UPDATE alert_delivery/i.test(sql)) {
        alertUpdates.push({ alert_id: values[0], status: values[1], attempt_count: values[2], delivered_via: values[5] })
        return { rows: [], rowCount: 1 }
      }
      return { rows: [], rowCount: 0 }
    },
  }

  const scope = {
    resolve: (key: string) => {
      if (key === "logger") {
        return { info() {}, error: (m: string) => errors.push(m) }
      }
      if (key === "__pg_connection__") {
        if (options.noPg) {
          throw new Error("unresolved __pg_pool__")
        }
        return { connect: async () => {
          // Ograniczona pula: zagnieżdżone acquire odtwarza timeout od razu.
          // Każdy lease ma osobny uchwyt; zapytania po release są błędem.
          if (pool.active >= (options.poolMax ?? Infinity) || pool.acquired + pool.rejected + 1 === options.failAcquire) {
            pool.rejected += 1
            throw new Error("pool_acquire_timeout")
          }
          pool.active += 1
          pool.acquired += 1
          pool.peak = Math.max(pool.peak, pool.active)
          let released = false
          return {
            query: async (sql: string, values: ReadonlyArray<unknown> = []) => {
              if (released) throw new Error("query_after_release")
              return client.query(sql, values)
            },
            release: () => {
              if (released) throw new Error("double_release")
              released = true
              pool.active -= 1
              pool.released += 1
            },
          }
        } }
      }
      throw new Error(`unresolved ${key}`)
    },
  }

  const res = new EventEmitter() as EventEmitter & {
    status: (c: number) => unknown
  }
  res.status = (_c: number) => res

  const req = { params: { id: CART_ID }, scope }

  return { req, res, registry, alertRows, alertUpdates, errors, pool }
}

/** Odczekuje na mikro-zadania guardu odpalonego z `res.on("finish")`. */
async function settle(): Promise<void> {
  for (let i = 0; i < 10; i++) {
    await new Promise((resolve) => setImmediate(resolve))
  }
}

beforeEach(() => {
  _resetRingBuffer()
  delete cartCompletionAlarmDeps.deliver
  delete cartCompletionAlarmDeps.deliverDeps
})

describe("Story 3.5 AC4 poz. 4 (EC-43) — nieodwrócone obciążenie NIE znika w ciszy", () => {
  it("nieudany completion z AUTORYZOWANĄ sesją i bez zamówienia ⇒ TRWAŁY wpis + ALARM", async () => {
    const h = makeHarness({
      unreversed: [
        {
          payment_session_id: "ps_1",
          status: "authorized",
          payment_collection_id: "pc_1",
          payment_intent_id: "pi_ec43",
          sales_channel_id: "sc_bonbeauty",
        },
      ],
    })

    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    await cartCompletionAuthorizationGuardMiddleware(h.req as any, h.res as any, () => {})
    h.res.status(500)
    h.res.emit("finish")
    await settle()

    expect(h.registry).toHaveLength(1)
    const row = h.registry[0]
    expect(row.compensation_kind).toBe("cart_payment_authorization_cancel")
    expect(row.delivery_path).toBe(CART_COMPLETION_DELIVERY_PATH)
    expect(row.failure_code).toBe(UNREVERSED_AUTHORIZATION_FAILURE_CODE)
    expect(row.payment_intent_id).toBe("pi_ec43")
    // `market_id` jest NOT NULL (AD-22) — bez rynku wiersz odpadłby na bazie.
    expect(row.market_id).toBe("sc_bonbeauty")
    expect(String(row.failure_detail)).toContain("EC-43")

    // Alarm jako DRUGI nośnik obok wpisu.
    const alerts = getRingBuffer().filter(
      (e) => e.code === COMPENSATION_FAILURE_ALERT_CODE
    )
    expect(alerts).toHaveLength(1)
    expect(alerts[0].context?.registry_persisted).toBe(true)

    // …i log, który przestaje być JEDYNYM nośnikiem.
    expect(h.errors.join("\n")).toContain("NIEODWROCONE OBCIAZENIE")
  })

  it("status `captured` też jest łapany — defekt EC-43 połyka anulowanie niezależnie od zaawansowania płatności", async () => {
    const h = makeHarness({
      unreversed: [
        {
          payment_session_id: "ps_2",
          status: "captured",
          payment_collection_id: "pc_2",
          payment_intent_id: "pi_captured",
          sales_channel_id: "sc_bonbeauty",
        },
      ],
    })
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    await cartCompletionAuthorizationGuardMiddleware(h.req as any, h.res as any, () => {})
    h.res.status(500)
    h.res.emit("finish")
    await settle()

    expect(h.registry).toHaveLength(1)
    expect(h.registry[0].payment_intent_id).toBe("pi_captured")
  })

  it("N sesji bez zamówienia ⇒ N ROZŁĄCZNYCH wierszy, nie jeden zbiorczy", async () => {
    const h = makeHarness({
      unreversed: [
        {
          payment_session_id: "ps_a",
          status: "authorized",
          payment_collection_id: "pc_a",
          payment_intent_id: "pi_a",
          sales_channel_id: "sc_bonbeauty",
        },
        {
          payment_session_id: "ps_b",
          status: "authorized",
          payment_collection_id: "pc_b",
          payment_intent_id: "pi_b",
          sales_channel_id: "sc_bonbeauty",
        },
      ],
    })
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    await cartCompletionAuthorizationGuardMiddleware(h.req as any, h.res as any, () => {})
    h.res.status(500)
    h.res.emit("finish")
    await settle()

    expect(h.registry).toHaveLength(2)
    const ids = new Set(h.registry.map((r) => r.failure_id))
    expect(ids.size).toBe(2)
  })

  it("KONTROLA PRZECIWNA: completion UDANY nie zapisuje niczego", async () => {
    const h = makeHarness({
      unreversed: [
        {
          payment_session_id: "ps_1",
          status: "authorized",
          payment_collection_id: "pc_1",
          payment_intent_id: "pi_ec43",
          sales_channel_id: "sc_bonbeauty",
        },
      ],
    })
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    await cartCompletionAuthorizationGuardMiddleware(h.req as any, h.res as any, () => {})
    h.res.status(200)
    h.res.emit("finish")
    await settle()

    expect(h.registry).toHaveLength(0)
    expect(
      getRingBuffer().filter((e) => e.code === COMPENSATION_FAILURE_ALERT_CODE)
    ).toHaveLength(0)
  })

  it("KONTROLA PRZECIWNA: porażka BEZ nieodwróconego obciążenia nie zapisuje niczego", async () => {
    // Zwykły błąd walidacji koszyka — bramka nie może krzyczeć na zdrowej
    // ścieżce, bo to uczy ignorować jej czerwień.
    const h = makeHarness({ unreversed: [] })
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    await cartCompletionAuthorizationGuardMiddleware(h.req as any, h.res as any, () => {})
    h.res.status(400)
    h.res.emit("finish")
    await settle()

    expect(h.registry).toHaveLength(0)
    expect(h.errors.join("\n")).not.toContain("NIEODWROCONE")
  })

  it("brak dostępu do PG ⇒ „nie dało się SPRAWDZIĆ\" jest powiedziane, a nie przemilczane", async () => {
    const h = makeHarness({ unreversed: [], noPg: true })
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    await cartCompletionAuthorizationGuardMiddleware(h.req as any, h.res as any, () => {})
    h.res.status(500)
    h.res.emit("finish")
    await settle()

    // Brak pomiaru jest informacją, nie jej brakiem.
    expect(h.errors.join("\n")).toContain("NIE DOSZLA DO SKUTKU")
  })

  it("middleware NIE blokuje łańcucha — `next()` woła się zawsze i od razu", async () => {
    const h = makeHarness({ unreversed: [] })
    let called = 0
    await cartCompletionAuthorizationGuardMiddleware(
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      h.req as any,
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      h.res as any,
      () => {
        called += 1
      }
    )
    expect(called).toBe(1)
  })
})

describe("Story 8.3 AC2 — porażka kompensacji: wiersz rejestru + wiersz alarmu + deliverAlert (8.1)", () => {
  const UNREVERSED = [
    {
      payment_session_id: "ps_83",
      status: "authorized",
      payment_collection_id: "pc_83",
      payment_intent_id: "pi_83",
      sales_channel_id: "sc_bonbeauty",
    },
  ]

  function captureChannel() {
    const delivered: Array<Record<string, unknown>> = []
    cartCompletionAlarmDeps.deliverDeps = {
      channels: [{ kind: "webhook", deliver: async (a) => void delivered.push(a as unknown as Record<string, unknown>) }],
    }
    return delivered
  }

  it("nieudany completion z nieodwróconą autoryzacją ⇒ wiersz money_path_compensation_failure, wiersz alert_delivery i deliverAlert", async () => {
    const delivered = captureChannel()
    const h = makeHarness({ unreversed: UNREVERSED })
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    await cartCompletionAuthorizationGuardMiddleware(h.req as any, h.res as any, () => {})
    h.res.status(500)
    h.res.emit("finish")
    await settle()

    expect(h.registry).toHaveLength(1)
    expect(h.alertRows).toHaveLength(1)
    expect(h.alertRows[0].source).toBe(CART_COMPLETION_ALARM_SOURCE)
    expect(h.alertRows[0].alert_code).toBe(COMPENSATION_FAILURE_ALERT_CODE)
    expect(String(h.alertRows[0].dedup_key)).toContain(`cart:${CART_ID}:unreversed_authorization`)
    // deliverAlert wywołany realnym kanałem, wynik próby zapisany na wierszu.
    expect(delivered).toHaveLength(1)
    expect(delivered[0].code).toBe(COMPENSATION_FAILURE_ALERT_CODE)
    // Story 8.2 fix r2 (R-2, AD-72): 2xx nadawcy bez odczytu odbiorcy nie zapisuje kanału —
    // `delivered_via` na wierszu pochodzi wyłącznie z `confirmAlertReceipt` (tu brak czytnika w env).
    expect(h.alertUpdates).toEqual([
      expect.objectContaining({ alert_id: h.alertRows[0].alert_id, status: "delivered", attempt_count: 1, delivered_via: null }),
    ])
  })

  it.each([false, true])("pula max=1: sonda zwalnia uchwyt przed writerem i alarmem (błąd sondy=%s)", async (probeError) => {
    const delivered = captureChannel()
    const h = makeHarness({ unreversed: UNREVERSED, poolMax: 1, probeError })
    await cartCompletionAuthorizationGuardMiddleware(h.req as never, h.res as never, () => {})
    h.res.status(500)
    h.res.emit("finish")
    await settle()

    expect(h.registry).toHaveLength(probeError ? 0 : 1)
    expect(h.alertRows).toHaveLength(1)
    expect(delivered).toHaveLength(1)
    expect(h.alertUpdates[0]).toEqual(expect.objectContaining({ status: "delivered" }))
    const context = delivered[0].context as Record<string, unknown>
    expect(context.failure_code).toBe(probeError ? "unreversed_authorization_probe_failed" : "unreversed_authorization")
    expect(context.registry_persisted).toBe(!probeError)
    expect(h.pool).toEqual({ active: 0, peak: 1, acquired: probeError ? 2 : 3, released: probeError ? 2 : 3, rejected: 0 })
  })

  it("pula max=1: brak obciążenia zwalnia sondę bez writera i alarmu", async () => {
    const h = makeHarness({ unreversed: [], poolMax: 1 })
    await cartCompletionAuthorizationGuardMiddleware(h.req as never, h.res as never, () => {})
    h.res.status(400)
    h.res.emit("finish")
    await settle()
    expect(h.registry).toHaveLength(0)
    expect(h.alertRows).toHaveLength(0)
    expect(h.pool).toEqual({ active: 0, peak: 1, acquired: 1, released: 1, rejected: 0 })
  })

  it("pula max=1: awaria writera po sondzie nie używa zwolnionego klienta i nie ucisza alarmu", async () => {
    const delivered = captureChannel()
    const h = makeHarness({ unreversed: UNREVERSED, poolMax: 1, failAcquire: 2 })
    await cartCompletionAuthorizationGuardMiddleware(h.req as never, h.res as never, () => {})
    h.res.status(500)
    h.res.emit("finish")
    await settle()
    expect(h.registry).toHaveLength(0)
    expect(h.alertRows).toHaveLength(1)
    expect(delivered).toHaveLength(1)
    expect((delivered[0].context as Record<string, unknown>).registry_persisted).toBe(false)
    expect(getRingBuffer()).toEqual(expect.arrayContaining([
      expect.objectContaining({ context: expect.objectContaining({
        registry_error: expect.stringContaining("compensation_registry_writer_unavailable"),
        registry_writer_origin: null,
      }) }),
    ]))
    expect(h.pool).toEqual({ active: 0, peak: 1, acquired: 2, released: 2, rejected: 1 })
  })

  it("brak skonfigurowanego kanału ⇒ wiersz alarmu zostaje pending z nazwanym kodem (nie cisza)", async () => {
    cartCompletionAlarmDeps.deliverDeps = { channels: [] }
    const h = makeHarness({ unreversed: UNREVERSED })
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    await cartCompletionAuthorizationGuardMiddleware(h.req as any, h.res as any, () => {})
    h.res.status(500)
    h.res.emit("finish")
    await settle()

    expect(h.alertRows).toHaveLength(1)
    expect(h.alertUpdates[0]).toEqual(expect.objectContaining({ status: "pending", attempt_count: 1 }))
    expect(getRingBuffer().some((e) => e.code === "ALERT_CHANNEL_NOT_CONFIGURED")).toBe(true)
  })

  it("sonda kompensacji niedostępna ⇒ alarm też idzie przez deliver 8.1 (registry_persisted=false)", async () => {
    const calls: Array<Record<string, unknown>> = []
    cartCompletionAlarmDeps.deliver = async (a) => {
      calls.push(a as unknown as Record<string, unknown>)
      return { status: "delivered", delivered_via: "webhook", attempts: [{ channel: "webhook", ok: true }] }
    }
    const h = makeHarness({ unreversed: [], noPg: true })
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    await cartCompletionAuthorizationGuardMiddleware(h.req as any, h.res as any, () => {})
    h.res.status(500)
    h.res.emit("finish")
    await settle()

    expect(calls).toHaveLength(1)
    expect((calls[0].context as Record<string, unknown>).failure_code).toBe("unreversed_authorization_probe_failed")
    expect((calls[0].context as Record<string, unknown>).registry_persisted).toBe(false)
  })

  it("KONTROLA PRZECIWNA: porażka bez nieodwróconego obciążenia nie tworzy wiersza alarmu", async () => {
    const delivered = captureChannel()
    const h = makeHarness({ unreversed: [] })
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    await cartCompletionAuthorizationGuardMiddleware(h.req as any, h.res as any, () => {})
    h.res.status(400)
    h.res.emit("finish")
    await settle()

    expect(h.alertRows).toHaveLength(0)
    expect(delivered).toHaveLength(0)
  })
})
