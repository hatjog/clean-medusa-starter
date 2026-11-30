/**
 * v1.17.0 Story 6.2 AC4 (FR-16 T1, AD-67, DW-15-347) — ponowna inicjalizacja
 * płatności dla tego samego koszyka nie tworzy drugiego obciążenia.
 *
 * `POST /store/payment-collections/:id/payment-sessions` (route.ts obok) woła
 * `createPaymentSessionsWorkflow`, który kasuje sesję i tworzy NOWY
 * PaymentIntent. Przed nim stoi `paymentSessionReinitGuardMiddleware`. Suita
 * sprawdza (1) że guard jest zamontowany na REALNEJ konfiguracji tras dla tego
 * matchera i metody POST, (2) że przy PI obciążonym / w toku nie dochodzi do
 * handlera (zero nowego PI), (3) kontrolę dodatnią dla PI nieobciążonego
 * (porzucony 3DS `requires_action` — ponowienie dozwolone) i (4) mutanta.
 * Bez bazy: odczyt sesji i PSP są dublerami (wariant PG: profil
 * `cart-completion-psp-authority-pg`, plik `*.retry.integration.test.ts`).
 */
import { describe, expect, it } from "@jest/globals"

import middlewaresConfig from "../../../../../middlewares"
import {
  createPaymentSessionReinitGuard,
  paymentSessionReinitGuardMiddleware,
} from "../../../../../middlewares/payment-session-reinit-guard"

const COLLECTION = "pay_col_story62"
const FIRST_PI = "pi_story62_first"

type Res = { statusCode: number; body: Record<string, unknown> | null }

function makeRes() {
  const res: Res & { status: (c: number) => unknown; json: (b: unknown) => unknown } = {
    statusCode: 200,
    body: null,
    status(code: number) {
      res.statusCode = code
      return res
    },
    json(body: unknown) {
      res.body = body as Record<string, unknown>
      return res
    },
  }
  return res
}

/** Symulacja handlera trasy: przejście guarda = Medusa tworzy NOWY PI. */
async function reinit(
  guard: (req: never, res: never, next: (err?: unknown) => void) => Promise<void>,
  intents: string[]
) {
  const res = makeRes()
  let passed = false
  await guard({ params: { id: COLLECTION }, scope: { resolve: () => ({}) } } as never, res as never, () => {
    passed = true
  })
  if (passed) intents.push(`pi_story62_new_${intents.length}`)
  return { res, passed }
}

function guardFor(status: string | Error) {
  return createPaymentSessionReinitGuard({
    readQuery: async () => [{ payment_intent_id: FIRST_PI }],
    retrievePaymentIntentStatus: async () => {
      if (status instanceof Error) throw status
      return status
    },
  }) as never
}

describe("Story 6.2 AC4 — ponowna inicjalizacja bez drugiego obciążenia", () => {
  it("guard jest zamontowany na POST /store/payment-collections/:id/payment-sessions", () => {
    const route = middlewaresConfig.routes?.find(
      r => r.matcher === "/store/payment-collections/:id/payment-sessions"
    )
    expect(route).toBeDefined()
    expect(route?.methods).toContain("POST")
    expect(route?.middlewares).toContain(paymentSessionReinitGuardMiddleware)
  })

  it.each(["succeeded", "requires_capture", "processing"])(
    "PI %s ⇒ 409 payment_intent_in_flight, handler nie tworzy nowego PI",
    async status => {
      const intents = [FIRST_PI]
      const { res, passed } = await reinit(guardFor(status), intents)
      expect(res.statusCode).toBe(409)
      expect(res.body?.code).toBe("payment_intent_in_flight")
      expect(res.body?.payment_intent_ids).toEqual([FIRST_PI])
      expect(passed).toBe(false)
      expect(intents).toEqual([FIRST_PI])
    }
  )

  it("PSP nieczytelny ⇒ 503 fail-closed, zero nowego PI", async () => {
    const intents = [FIRST_PI]
    const { res, passed } = await reinit(guardFor(new Error("stripe down")), intents)
    expect(res.statusCode).toBe(503)
    expect(passed).toBe(false)
    expect(intents).toEqual([FIRST_PI])
  })

  it.each(["requires_action", "requires_payment_method", "canceled"])(
    "kontrola dodatnia: PI %s (nic nie pobrano) ⇒ ponowienie dozwolone",
    async status => {
      const intents = [FIRST_PI]
      const { passed } = await reinit(guardFor(status), intents)
      expect(passed).toBe(true)
      expect(intents).toHaveLength(2)
    }
  )

  it("mutant: guard przepuszczający wszystko daje drugi PI przy PI obciążonym", async () => {
    const intents = [FIRST_PI]
    const mutant = (async (_req: never, _res: never, next: () => void) => next()) as never
    await reinit(mutant, intents)
    expect(intents).not.toEqual([FIRST_PI])
  })
})
