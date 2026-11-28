/**
 * v1.16.0 Story 11.3 AC-1/AC-4 (unit) — POST /admin/recovery/:population/:id/propose|approve:
 * aktor WYŁĄCZNIE z sesji (`withOperatorAuth`), pole aktora w body odrzucone,
 * 401 z wrappera bez wywołania handlera (DW-15-341 p.2, także GET 4.7),
 * odmowa rynku przed transakcją.
 */
import { afterEach, describe, expect, it } from "@jest/globals"

import { POST as PROPOSE } from "../[population]/[id]/propose/route"
import { POST as APPROVE } from "../[population]/[id]/approve/route"
import { GET } from "../route"
import { __setKnexForAdminMarketTests } from "../../../../lib/admin-market-context"
import {
  ACTOR_BODY_FIELDS,
  handleRecoveryStep,
  parseRecoveryStepBody,
  RECOVERY_ACTION_CODES,
  type RecoveryTransaction,
} from "../../../../lib/recovery/recovery-action-http"
import { withOperatorAuth } from "../../../../middlewares/with-operator-auth"
import {
  RECOVERY_STRIPE_TEST_KEY_ENV_VAR,
  verifyStripeReference,
  type StripeVerifierFetch,
} from "../../../../lib/recovery/recovery-stripe-verifier"

type Res = { statusCode: number; body: any; status: (c: number) => Res; json: (b: unknown) => Res }
function res(): Res {
  const r: Res = {
    statusCode: 200,
    body: undefined,
    status(c) {
      r.statusCode = c
      return r
    },
    json(b) {
      r.body = b
      return r
    },
  }
  return r
}

function knexWithGrants(grants: Array<[string, string]>) {
  const builder = (table: string) => {
    const where: Record<string, unknown> = {}
    const q = {
      select: () => q,
      where: (k: string, v: unknown) => {
        where[k] = v
        return q
      },
      whereNull: () => q,
      andWhere: () => q,
      first: async () => undefined,
      limit: async () =>
        table === "admin_market_grants" && grants.some(([a, m]) => a === where.admin_user_id && m === where.market_id)
          ? [{ admin_user_id: where.admin_user_id }]
          : [],
      then: (ok: (v: unknown[]) => unknown) => ok([]),
    }
    return q
  }
  return builder as unknown as Parameters<typeof __setKnexForAdminMarketTests>[0]
}

const silent = { resolve: () => ({ warn: () => undefined, error: () => undefined, info: () => undefined }) }

function req(opts: { auth?: boolean; body?: unknown; market?: string; actor?: string } = {}) {
  return {
    auth_context: opts.auth === false ? undefined : { actor_id: opts.actor ?? "user_a", actor_type: "user" },
    params: { population: "compensation_failure", id: "mpcf_1" },
    query: { market_id: opts.market ?? "mkt_a" },
    headers: {},
    body: opts.body ?? { action: "retry", target_state: "recovery_in_progress", expected_version: 1 },
    scope: silent,
  } as never
}

const forbiddenTransaction: RecoveryTransaction = async () => {
  throw new Error("transakcja nie może wystartować")
}

afterEach(() => __setKnexForAdminMarketTests(undefined))

describe("Story 11.3 — 401 z wrappera withOperatorAuth (handler niewywołany)", () => {
  for (const [name, route] of [
    ["propose", PROPOSE],
    ["approve", APPROVE],
    ["GET 4.7", GET],
  ] as const) {
    it(`${name}: brak sesji ⇒ 401 z kodem wrappera, bez kodu handlera`, async () => {
      const r = res()
      await route(req({ auth: false }), r as never, (() => undefined) as never)
      expect(r.statusCode).toBe(401)
      expect(r.body).toEqual({ message: "Unauthorized — valid admin session required" })
    })
  }

  it("handler wywołany bez operatorAuth (ominięty wrapper) też odmawia 401", async () => {
    const r = res()
    await handleRecoveryStep("propose", req() as never, r as never, { transaction: forbiddenTransaction })
    expect(r.statusCode).toBe(401)
    expect(r.body.code).toBe(RECOVERY_ACTION_CODES.unauthenticated)
  })
})

describe("Story 11.3 — aktor z sesji, nie z body", () => {
  for (const field of ACTOR_BODY_FIELDS) {
    it(`pole "${field}" w body ⇒ 400 ${RECOVERY_ACTION_CODES.actorInBody}`, () => {
      const parsed = parseRecoveryStepBody("propose", "compensation_failure", "mpcf_1", {
        action: "retry",
        target_state: "recovery_in_progress",
        expected_version: 1,
        [field]: "user_spoof",
      })
      expect(parsed).toEqual(expect.objectContaining({ ok: false, code: RECOVERY_ACTION_CODES.actorInBody }))
    })
  }

  it("recorded_by w evidence ⇒ 400 (poświadczenie wypełnia serwer)", () => {
    const parsed = parseRecoveryStepBody("propose", "compensation_failure", "mpcf_1", {
      action: "resolve",
      target_state: "closed_unrecoverable",
      expected_version: 1,
      evidence: { kind: "written_off_with_approval", reference: "INC-1", recorded_by: { actor_id: "x" } },
    })
    expect(parsed).toEqual(expect.objectContaining({ ok: false, code: RECOVERY_ACTION_CODES.actorInBody }))
  })

  it("approve z evidence w body ⇒ 400 (evidence należy do propozycji)", () => {
    const parsed = parseRecoveryStepBody("approve", "compensation_failure", "mpcf_1", {
      action: "resolve",
      target_state: "closed_unrecoverable",
      expected_version: 1,
      evidence: { kind: "written_off_with_approval", reference: "INC-1" },
    })
    expect(parsed.ok).toBe(false)
  })

  it("akcja spoza pary retry/resolve ⇒ 400", () => {
    const parsed = parseRecoveryStepBody("propose", "compensation_failure", "mpcf_1", {
      action: "take_ownership",
      target_state: "open",
      expected_version: 1,
    })
    expect(parsed.ok).toBe(false)
  })

  it("propose zapisuje aktora z req.operatorAuth (sesja), nie z body", async () => {
    __setKnexForAdminMarketTests(knexWithGrants([["user_session", "mkt_a"]]))
    const inserted: unknown[][] = []
    const transaction: RecoveryTransaction = async (_req, _scope, fn) =>
      fn({
        query: async (sql: string, values?: ReadonlyArray<unknown>) => {
          if (/^\s*SELECT failure_id AS population_id/.test(sql)) {
            return {
              rows: [
                {
                  population_id: "mpcf_1",
                  instance_id: "gp_test",
                  market_id: "mkt_a",
                  state: "open",
                  owner_type: "operator_role",
                  owner_id: "ops-recovery",
                  version: 1,
                  retry_count: 0,
                  resolution_evidence: null,
                  payment_intent_id: "pi_1",
                },
              ] as never[],
            }
          }
          if (/INSERT INTO recovery_action_step/.test(sql)) inserted.push([...(values ?? [])])
          return { rows: [] }
        },
      })
    const r = res()
    const route = withOperatorAuth((rq, rs) =>
      handleRecoveryStep("propose", rq, rs, { transaction, instanceId: () => "gp_test", newAuditId: () => "aud_1", now: () => "2026-11-15T00:00:00.000Z" })
    )
    await route(req({ actor: "user_session" }), r as never, (() => undefined) as never)
    expect(r.statusCode).toBe(201)
    expect(r.body.outcome).toBe("proposed")
    expect(inserted).toHaveLength(1)
    expect(inserted[0][11]).toBe("user_session")
    expect(JSON.parse(String(inserted[0][12]))).toEqual(
      expect.objectContaining({ actor_id: "user_session", session_source: "medusa_admin_session" })
    )
  })

  it("rynek spoza uprawnień ⇒ 403 przed transakcją", async () => {
    __setKnexForAdminMarketTests(knexWithGrants([["user_a", "mkt_a"]]))
    const r = res()
    const route = withOperatorAuth((rq, rs) => handleRecoveryStep("approve", rq, rs, { transaction: forbiddenTransaction, instanceId: () => "gp_test" }))
    await route(req({ market: "mkt_b" }), r as never, (() => undefined) as never)
    expect(r.statusCode).toBe(403)
    expect(r.body.code).toBe(RECOVERY_ACTION_CODES.marketForbidden)
  })

  describe("Story 8.1 AC3 (fix r1/r2) — weryfikator Stripe TEST na ścieżce resolve", () => {
    function resolveTx(inserted: unknown[][], priorPropose = false, priorApproved = false, priorAudit: Record<string, unknown> = {}): RecoveryTransaction {
      return async (_req, _scope, fn) =>
        fn({
          query: async (sql: string, values?: ReadonlyArray<unknown>) => {
            if (/^\s*SELECT failure_id AS population_id/.test(sql)) {
              return {
                rows: [
                  {
                    population_id: "mpcf_1", instance_id: "gp_test", market_id: "mkt_a", state: "open",
                    owner_type: "operator_role", owner_id: "ops-recovery", version: 1, retry_count: 0,
                    resolution_evidence: null, payment_intent_id: "pi_1",
                  },
                ] as never[],
              }
            }
            // fix r3: zajęty claim approve (replay po zatwierdzeniu)
            if (priorApproved && /FROM recovery_action_step/.test(sql) && /step_key = \$3/.test(sql) && String(values?.[2] ?? "").startsWith("approve:")) {
              return {
                rows: [
                  { audit_id: "aud_approved", step: "approve", outcome: "applied", actor_id: "user_b", target_state: "resolved_recovered", resolution_evidence: null, audit: {} },
                ] as never[],
              }
            }
            // fix r2: zajęty claim propozycji (powtórka) — tylko dla klucza propose
            if (priorPropose && /FROM recovery_action_step/.test(sql) && /step_key = \$3/.test(sql) && String(values?.[2] ?? "").startsWith("propose:")) {
              return {
                rows: [
                  {
                    audit_id: "aud_prior", step: "propose", outcome: "proposed", actor_id: "user_a", target_state: "resolved_recovered",
                    resolution_evidence: { kind: "refund_confirmed", reference: "pi_1" }, audit: priorAudit,
                  },
                ] as never[],
              }
            }
            if (/INSERT INTO recovery_action_step/.test(sql)) inserted.push([...(values ?? [])])
            return { rows: [] }
          },
        })
    }
    const body = { action: "resolve", target_state: "resolved_recovered", expected_version: 1, evidence: { kind: "refund_confirmed", reference: "pi_1" } }
    const KEY_ENV = { [RECOVERY_STRIPE_TEST_KEY_ENV_VAR]: "sk_test_fake_for_unit" }
    const PI = { id: "pi_1", object: "payment_intent", status: "succeeded", amount: 100, currency: "pln", livemode: false }

    /** Stub HTTP Stripe: PI opłacony; lista zwrotów PI zależna od wariantu. */
    function stripeFetch(refunds: unknown[] | "down", seen: string[]): StripeVerifierFetch {
      return async (url) => {
        seen.push(url)
        if (url.includes("/refunds?payment_intent=")) {
          if (refunds === "down") return { status: 503, json: async () => ({}) }
          return { status: 200, json: async () => ({ object: "list", data: refunds }) }
        }
        return { status: 200, json: async () => PI }
      }
    }

    async function propose(
      mode: "refunded" | "not_refunded" | "psp_down" | "FAIL" | "NEEDS-LIVE-RUN",
      opts: { priorPropose?: boolean; priorApproved?: boolean; priorAudit?: Record<string, unknown>; reference?: string } = {}
    ) {
      __setKnexForAdminMarketTests(knexWithGrants([["user_a", "mkt_a"]]))
      const inserted: unknown[][] = []
      const asked: string[] = []
      const seen: string[] = []
      const r = res()
      const route = withOperatorAuth((rq, rs) =>
        handleRecoveryStep("propose", rq, rs, {
          transaction: resolveTx(inserted, opts.priorPropose, opts.priorApproved, opts.priorAudit),
          instanceId: () => "gp_test",
          newAuditId: () => "aud_s",
          now: () => "2026-11-28T00:00:00.000Z",
          stripeVerifier: async (reference, purpose) => {
            asked.push(`${purpose}:${reference}`)
            if (mode === "FAIL") return { verdict: "FAIL", reference, kind: "payment_intent", reason: "stripe_reference_not_found", http_status: 404 }
            if (mode === "NEEDS-LIVE-RUN") return { verdict: "NEEDS-LIVE-RUN", reference, probe: "z1_key_missing" }
            const refunds =
              mode === "refunded" ? [{ id: "re_1", object: "refund", status: "succeeded", amount: 100, payment_intent: "pi_1", livemode: false }] : mode === "psp_down" ? "down" : []
            return verifyStripeReference(reference, { purpose, env: KEY_ENV, fetch: stripeFetch(refunds as never, seen) })
          },
        })
      )
      const b = opts.reference ? { ...body, evidence: { kind: "refund_confirmed", reference: opts.reference } } : body
      await route(req({ body: b }), r as never, (() => undefined) as never)
      return { r, inserted, asked, seen }
    }

    it("fix r2 PASS: opłacony PI ZE zwrotem ⇒ PASS, zwrot w odpowiedzi i audycie kroku", async () => {
      const { r, inserted, asked, seen } = await propose("refunded")
      expect(asked).toEqual(["refund_confirmed:pi_1"])
      expect(seen.some((u) => u.includes("/refunds?payment_intent=pi_1"))).toBe(true)
      expect(r.statusCode).toBe(201)
      expect(r.body.stripe_verification).toMatchObject({ verdict: "PASS", stripe: { id: "pi_1" }, refunds: [{ id: "re_1", status: "succeeded" }] })
      expect(JSON.parse(String(inserted[0][15]))).toMatchObject({ stripe_verification: { verdict: "PASS" } })
    })

    it("fix r2 FAIL: opłacony PI BEZ zwrotu ⇒ refund_confirmed odrzucony (422), nie fałszywe PASS", async () => {
      const { r, inserted } = await propose("not_refunded")
      expect(r.statusCode).toBe(422)
      expect(r.body.outcome).toBe("refused_invalid_transition")
      expect(r.body.stripe_verification).toMatchObject({ verdict: "FAIL", reason: "stripe_no_refund_for_payment_intent" })
      expect(JSON.parse(String(inserted[0][15]))).toMatchObject({ stripe_verification: { verdict: "FAIL" } })
    })

    it("fix r2: przejściowa awaria PSP ⇒ 503 (do ponowienia), nie 422", async () => {
      const { r } = await propose("psp_down")
      expect(r.statusCode).toBe(503)
      expect(r.body.outcome).toBe("refused_domain_adapter_unavailable")
      expect(r.body.stripe_verification).toMatchObject({ verdict: "FAIL", transient: true, http_status: 503 })
    })

    it("fix r2: powtórka propozycji (replayed, 200) zachowuje stripe_verification w odpowiedzi i audycie", async () => {
      // fix r4: propozycja zapisuje wynik w audycie kroku — replay oddaje TEN zapis
      const stored = { verdict: "PASS", reference: "pi_1", kind: "payment_intent", refunds: [{ id: "re_1" }] }
      const { r, inserted } = await propose("refunded", { priorPropose: true, priorAudit: { stripe_verification: stored } })
      expect(r.statusCode).toBe(200)
      expect(r.body.outcome).toBe("replayed")
      expect(r.body.stripe_verification).toMatchObject({ verdict: "PASS", refunds: [{ id: "re_1" }] })
      expect(JSON.parse(String(inserted[0][15]))).toMatchObject({ stripe_verification: { verdict: "PASS" } })
    })

    it("fix r3 (codex F5): replay PO approve oddaje stripe_verification zapisane przy propozycji (odpowiedź i audyt)", async () => {
      const stored = { verdict: "PASS", reference: "pi_1", kind: "payment_intent", refunds: [{ id: "re_stored" }] }
      const { r, inserted, asked } = await propose("refunded", { priorPropose: true, priorApproved: true, priorAudit: { stripe_verification: stored } })
      expect(r.statusCode).toBe(200)
      expect(r.body.outcome).toBe("replayed")
      expect(asked).toEqual([])
      expect(r.body.stripe_verification).toEqual(stored)
      expect(JSON.parse(String(inserted[0][15]))).toMatchObject({ approved_audit_id: "aud_approved", stripe_verification: stored })
    })

    it("fix r3: replay przed approve oddaje ZAPISANY wynik Stripe, nie nowy (powtórka nie zmienia werdyktu)", async () => {
      const stored = { verdict: "PASS", reference: "pi_1", kind: "payment_intent", refunds: [{ id: "re_stored" }] }
      const { r } = await propose("refunded", { priorPropose: true, priorAudit: { stripe_verification: stored } })
      expect(r.body.outcome).toBe("replayed")
      expect(r.body.stripe_verification).toEqual(stored)
    })

    it("fix r4 (codex F5): replay przed approve NIE odpytuje Stripe — awaria PSP nie zmienia zapisanego PASS", async () => {
      const stored = { verdict: "PASS", reference: "pi_1", kind: "payment_intent", refunds: [{ id: "re_stored" }] }
      const { r, asked } = await propose("psp_down", { priorPropose: true, priorAudit: { stripe_verification: stored } })
      expect(r.statusCode).toBe(200)
      expect(r.body.outcome).toBe("replayed")
      expect(asked).toEqual([])
      expect(r.body.stripe_verification).toEqual(stored)
    })

    it("FAIL Stripe ⇒ propozycja odrzucona (422), nie przechodzi samym powiązaniem z wierszem", async () => {
      const { r } = await propose("FAIL")
      expect(r.statusCode).toBe(422)
      expect(r.body.outcome).toBe("refused_invalid_transition")
      expect(r.body.stripe_verification).toMatchObject({ verdict: "FAIL", reason: "stripe_reference_not_found" })
    })

    it("brak klucza TEST ⇒ NEEDS-LIVE-RUN jawnie w odpowiedzi (sonda Z-1), nie cichy PASS", async () => {
      const { r } = await propose("NEEDS-LIVE-RUN")
      expect(r.body.stripe_verification).toEqual({ verdict: "NEEDS-LIVE-RUN", reference: "pi_1", probe: "z1_key_missing" })
    })
  })
})
