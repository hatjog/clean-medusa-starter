import { describe, expect, it, jest, beforeAll, afterAll } from "@jest/globals"

import {
  EntitlementInstanceState,
  EntitlementTransitionError,
  EntitlementType,
  snapshotPolicy,
  type EntitlementPolicySnapshot,
} from "../models/entitlement"
import {
  RETENTION_AMOUNT_PCT_MAX,
  RETENTION_AMOUNT_PCT_MIN,
  isRetentionAmountWithinBoundary,
} from "../entitlement-boundary"
import {
  ENTITLEMENT_RETENTION_ISSUED_EVENT_TYPE,
  InMemoryIssueRetentionStore,
  IssueRetentionWorkflow,
  PostgresIssueRetentionStore,
  RetentionAmountBoundaryError,
  RetentionEntitlementNotFoundError,
  generateRetentionEntitlementCode,
  type RetentionEntitlement,
} from "../workflows/issue-retention"

function entitlement(
  overrides: Partial<RetentionEntitlement> = {}
): RetentionEntitlement {
  const issuedAt = new Date("2026-05-01T10:00:00Z")
  return {
    id: "ent_original_001",
    entitlement_profile_id: "voucher-kwotowy-365d",
    entitlement_type: EntitlementType.VOUCHER_AMOUNT,
    order_id: "ord_001",
    state: EntitlementInstanceState.ACTIVE,
    policy_snapshot: snapshotPolicy({
      validity_months: 12,
      currency: "PLN",
      refund_channel: "original_payment",
      extension: { enabled: true, fee_pct: 10 },
      // v1.15.0 Story 5.9: most kod → uprawnienie — retencja unieważnia
      // STARY kod razem z uprawnieniem, w tej samej transakcji.
      voucher_code: "GP-TEST-RETENTION-001",
    }),
    metadata: null,
    created_at: issuedAt,
    updated_at: issuedAt,
    issued_at: issuedAt,
    expires_at: new Date("2027-05-01T10:00:00Z"),
    market_id: "pl",
    sales_channel_id: "sc_pl",
    ...overrides,
  }
}

function workflowWith(rows: RetentionEntitlement[]) {
  const store = new InMemoryIssueRetentionStore(rows)
  const emit = jest.fn<() => Promise<void>>().mockResolvedValue(undefined)
  const workflow = new IssueRetentionWorkflow(store, { emit })
  return { store, emit, workflow }
}

describe("Story 5.1 r2 DW-15-908 — retention v2 w transakcyjnym outboxie", () => {
  it("niesie amount_minor i walutę źródła bez starego pola amount", async () => {
    const old = entitlement({ policy_snapshot: snapshotPolicy({ currency: "KWD", amount: 500, voucher_code: "GP-R2-RETENTION" }) })
    const { store, workflow, emit } = workflowWith([old])
    await workflow.issueRetention({ entitlement_id: old.id, amount: 550, reason: "retention", admin_user_id: "admin_r2" })
    expect(store.outbox).toHaveLength(1)
    expect(store.outbox[0]).toMatchObject({ event_type: "gp.entitlements.entitlement_retention_issued.v2",
      payload: { amount_minor: 550, currency: "KWD" } })
    expect(store.outbox[0].payload).not.toHaveProperty("amount")
    expect(emit).not.toHaveBeenCalled()
  })
  it("brak waluty odmawia przed mutacją źródła", async () => {
    const old = entitlement({ policy_snapshot: snapshotPolicy({ amount: 500 }) })
    const { store, workflow } = workflowWith([old])
    await expect(workflow.issueRetention({ entitlement_id: old.id, amount: 550, reason: "retention", admin_user_id: "admin_r2" })).rejects.toThrow("MINOR_UNITS_UNKNOWN_CURRENCY")
    expect(store.get(old.id)?.state).toBe(EntitlementInstanceState.ACTIVE)
    expect(store.outbox).toEqual([])
  })
})

// ---------------------------------------------------------------------------
// Boundary helper unit tests
// ---------------------------------------------------------------------------

describe("isRetentionAmountWithinBoundary", () => {
  it("accepts amount > 0 when original is unknown (DDL drift degradation)", () => {
    expect(isRetentionAmountWithinBoundary(1, null)).toBe(true)
    expect(isRetentionAmountWithinBoundary(9999, undefined)).toBe(true)
  })

  it("rejects amount <= 0 always", () => {
    expect(isRetentionAmountWithinBoundary(0)).toBe(false)
    expect(isRetentionAmountWithinBoundary(-1)).toBe(false)
    expect(isRetentionAmountWithinBoundary(0, null)).toBe(false)
    expect(isRetentionAmountWithinBoundary(0, 500)).toBe(false)
  })

  it("accepts amount exactly at RETENTION_AMOUNT_PCT_MIN (100%) of original", () => {
    expect(isRetentionAmountWithinBoundary(500, 500)).toBe(true) // 100%
  })

  it("accepts amount at 110% (typical retention offer)", () => {
    expect(isRetentionAmountWithinBoundary(550, 500)).toBe(true) // 110%
  })

  it("accepts amount exactly at RETENTION_AMOUNT_PCT_MAX (200%) of original", () => {
    const original = 500
    const amount = (original * RETENTION_AMOUNT_PCT_MAX) / 100
    expect(isRetentionAmountWithinBoundary(amount, original)).toBe(true)
  })

  it("rejects amount below 100% of original (masked partial refund)", () => {
    expect(isRetentionAmountWithinBoundary(499, 500)).toBe(false) // 99.8%
  })

  it("rejects amount above 200% of original (anti-abuse)", () => {
    expect(isRetentionAmountWithinBoundary(1001, 500)).toBe(false) // 200.2%
  })

  it("documents boundary constants have expected values", () => {
    expect(RETENTION_AMOUNT_PCT_MIN).toBe(100)
    expect(RETENTION_AMOUNT_PCT_MAX).toBe(200)
  })
})

// ---------------------------------------------------------------------------
// IssueRetentionWorkflow unit tests — cases (a)-(g) from AC6
// ---------------------------------------------------------------------------

describe("IssueRetentionWorkflow", () => {
  // (a) happy path: voids old + issues new retention instance atomically
  it("(a) happy path: voids old + issues retention instance with new code and amount", async () => {
    const old = entitlement()
    const { store, workflow } = workflowWith([old])

    const result = await workflow.issueRetention({
      entitlement_id: old.id,
      amount: 550,
      reason: "Customer requested refund; retention offer accepted.",
      admin_user_id: "user_admin_001",
      now: new Date("2026-05-16T10:00:00Z"),
      idempotency_key: "entitlement:ent_original_001:retention",
    })

    const oldAfter = store.get(old.id)
    const next = store.get(result.retention_entitlement_id)

    expect(oldAfter?.state).toBe(EntitlementInstanceState.VOIDED)
    expect(next?.state).toBe(EntitlementInstanceState.ACTIVE)
    expect(next?.id).toBe(result.retention_code)
    expect(next?.id).not.toBe(old.id)
    expect(result.amount).toBe(550)
    expect(next?.entitlement_type).toBe(old.entitlement_type)
  })

  // (b) amount <= 0 → 422 boundary
  it("(b) rejects amount <= 0 with RetentionAmountBoundaryError", async () => {
    const old = entitlement()
    const { workflow } = workflowWith([old])

    await expect(
      workflow.issueRetention({
        entitlement_id: old.id,
        amount: 0,
        reason: "Test",
        admin_user_id: "user_admin_001",
      })
    ).rejects.toBeInstanceOf(RetentionAmountBoundaryError)

    await expect(
      workflow.issueRetention({
        entitlement_id: old.id,
        amount: -100,
        reason: "Test",
        admin_user_id: "user_admin_001",
      })
    ).rejects.toBeInstanceOf(RetentionAmountBoundaryError)
  })

  // (c) incentive ratio outside boundary when original value resolvable
  it("(c) rejects when incentive ratio is outside boundary (original resolvable from snapshot)", async () => {
    // Policy snapshot carries `amount` = 500 (simulated)
    const old = entitlement({
      policy_snapshot: snapshotPolicy({
        validity_months: 12,
      currency: "PLN",
        refund_channel: "original_payment",
        amount: 500, // original value in snapshot
      }),
    })
    const { workflow } = workflowWith([old])

    // Below 100%: 499 / 500 = 99.8% → violation
    await expect(
      workflow.issueRetention({
        entitlement_id: old.id,
        amount: 499,
        reason: "Partial retention (below minimum)",
        admin_user_id: "user_admin_001",
      })
    ).rejects.toBeInstanceOf(RetentionAmountBoundaryError)

    // Above 200%: 1001 / 500 = 200.2% → violation
    await expect(
      workflow.issueRetention({
        entitlement_id: old.id,
        amount: 1001,
        reason: "Extreme retention (above maximum)",
        admin_user_id: "user_admin_001",
      })
    ).rejects.toBeInstanceOf(RetentionAmountBoundaryError)
  })

  // (d) source state not allowing VOIDED → EntitlementTransitionError
  it("(d) rejects with EntitlementTransitionError when source state cannot transition to VOIDED", async () => {
    for (const state of [
      EntitlementInstanceState.VOIDED,
      EntitlementInstanceState.SETTLED,
      EntitlementInstanceState.CLOSED,
    ]) {
      const old = entitlement({ state })
      const { workflow } = workflowWith([old])
      await expect(
        workflow.issueRetention({
          entitlement_id: old.id,
          amount: 550,
          reason: "Retention attempt",
          admin_user_id: "user_admin_001",
        })
      ).rejects.toBeInstanceOf(EntitlementTransitionError)
    }
  })

  // (e) retention profile resolution: body override > metadata > fallback verbatim snapshot
  it("(e) retention profile resolution: body override takes priority", async () => {
    const old = entitlement({
      metadata: { retention_voucher_template_id: "meta-template" },
    })
    const { store, workflow } = workflowWith([old])

    const result = await workflow.issueRetention({
      entitlement_id: old.id,
      amount: 550,
      reason: "Test body override",
      admin_user_id: "user_admin_001",
      retention_voucher_template_id: "body-override-template",
    })

    // Event payload carries the body-override template id
    expect(result.event!.payload.retention_voucher_template_id).toBe(
      "body-override-template"
    )
    // New entitlement exists and is ACTIVE
    const next = store.get(result.retention_entitlement_id)
    expect(next?.state).toBe(EntitlementInstanceState.ACTIVE)
  })

  it("(e) retention profile resolution: metadata template used when no body override", async () => {
    const old = entitlement({
      metadata: { retention_voucher_template_id: "meta-template" },
    })
    const { workflow } = workflowWith([old])

    const result = await workflow.issueRetention({
      entitlement_id: old.id,
      amount: 550,
      reason: "Test metadata fallback",
      admin_user_id: "user_admin_001",
      // no retention_voucher_template_id in body
    })

    expect(result.event!.payload.retention_voucher_template_id).toBe(
      "meta-template"
    )
  })

  it("(e) retention profile resolution: verbatim snapshot fallback when no template declared", async () => {
    const old = entitlement({ metadata: null })
    const { store, workflow } = workflowWith([old])

    const result = await workflow.issueRetention({
      entitlement_id: old.id,
      amount: 550,
      reason: "Test verbatim snapshot fallback",
      admin_user_id: "user_admin_001",
    })

    // No template id in event
    expect(result.event!.payload.retention_voucher_template_id).toBeUndefined()
    // policy_snapshot is deep-equal to source but not the same reference
    const next = store.get(result.retention_entitlement_id)
    // v1.15.0 Story 5.9 review-fix (MEDIUM-1): snapshot następcy jest verbatim
    // WE WSZYSTKIM POZA `voucher_code` — następca dostaje własny, świeżo wydany
    // kod. Poprzednia asercja („deep-equal") betonowała stan, w którym klientka
    // dostawała kod przed chwilą unieważniony przez tę samą transakcję.
    expect(next?.policy_snapshot).toEqual({
      ...(old.policy_snapshot as Record<string, unknown>),
      voucher_code: next?.id,
    })
    expect(next?.policy_snapshot).not.toBe(old.policy_snapshot)
  })

  // (f) event envelope shape: event_type / actor / idempotency_key / required payload fields
  it("(f) emits correct event envelope after state mutation", async () => {
    const old = entitlement()
    const { emit, store, workflow } = workflowWith([old])

    const result = await workflow.issueRetention({
      entitlement_id: old.id,
      amount: 550,
      reason: "Customer retention offer.",
      reason_code: "RETENTION_OFFER",
      admin_user_id: "user_admin_001",
      now: new Date("2026-05-16T10:00:00Z"),
      idempotency_key: "entitlement:ent_original_001:retention",
    })

    expect(store.outbox).toHaveLength(1)
    expect(emit).not.toHaveBeenCalled()
    expect(store.outbox[0]).toEqual(
      expect.objectContaining({
        schema_version: "1",
        event_type: ENTITLEMENT_RETENTION_ISSUED_EVENT_TYPE,
        actor: "market_operator",
        idempotency_key: "entitlement:ent_original_001:retention",
        payload: expect.objectContaining({
          original_entitlement_id: old.id,
          retention_entitlement_id: result.retention_entitlement_id,
          reason: "Customer retention offer.",
          reason_code: "RETENTION_OFFER",
          amount_minor: 550,
          currency: "PLN",
          admin_user_id: "user_admin_001",
          issued_at: "2026-05-16T10:00:00.000Z",
        }),
      })
    )
  })

  // (g) idempotency: repeated trigger with same key does NOT create second successor
  it("(g) idempotent: repeated trigger with same idempotency_key returns same result, no duplicate", async () => {
    const old = entitlement()
    const { emit, store, workflow } = workflowWith([old])
    const input = {
      entitlement_id: old.id,
      amount: 550,
      reason: "Customer retention offer.",
      admin_user_id: "user_admin_001",
      now: new Date("2026-05-16T10:00:00Z"),
      idempotency_key: "entitlement:ent_original_001:retention",
    }

    const first = await workflow.issueRetention(input)
    const second = await workflow.issueRetention(input)

    expect(second.retention_entitlement_id).toBe(first.retention_entitlement_id)
    expect(second.retention_code).toBe(first.retention_code)
    expect([...store.all()].filter((r) => r.id !== old.id)).toHaveLength(1)
    expect(store.outbox).toHaveLength(1)
    expect(emit).not.toHaveBeenCalled() // only on first trigger
  })

  // not-found case
  it("returns RetentionEntitlementNotFoundError for unknown entitlement", async () => {
    const { workflow } = workflowWith([])
    await expect(
      workflow.issueRetention({
        entitlement_id: "ent_missing",
        amount: 550,
        reason: "Retention offer",
        admin_user_id: "user_admin_001",
      })
    ).rejects.toBeInstanceOf(RetentionEntitlementNotFoundError)
  })

  // emit failure propagation (mirrors Story 2.5 M2 guard)
  it("persists the event atomically even when the bus is unavailable", async () => {
    const old = entitlement()
    const store = new InMemoryIssueRetentionStore([old])
    const emit = jest
      .fn<() => Promise<void>>()
      .mockRejectedValue(new Error("event bus unavailable"))
    const workflow = new IssueRetentionWorkflow(store, { emit })

    await expect(
      workflow.issueRetention({
        entitlement_id: old.id,
        amount: 550,
        reason: "Retention offer",
        admin_user_id: "user_admin_001",
        now: new Date("2026-05-16T10:00:00Z"),
        idempotency_key: "entitlement:ent_original_001:retention",
      })
    ).resolves.toMatchObject({ idempotent: false })

    // State was already mutated (old is VOIDED)
    const oldAfter = store.get(old.id)
    expect(oldAfter?.state).toBe(EntitlementInstanceState.VOIDED)
    // emit was retried once (2 attempts total)
    expect(emit).not.toHaveBeenCalled()
    expect(store.outbox).toHaveLength(1)
  })

  // Integration / lifecycle test (InMemory, authored-runnable per AC6 / authored-vs-applied posture)
  it("lifecycle: issue → active → issue_retention → old VOIDED + new retention ACTIVE with amount", async () => {
    const originalIssuedAt = new Date("2026-05-01T10:00:00Z")
    const retentionNow = new Date("2026-05-16T10:00:00Z")
    const originalExpiresAt = new Date("2027-05-01T10:00:00Z")
    const originalPolicy = snapshotPolicy({
      validity_months: 12,
      currency: "PLN",
      refund_channel: "original_payment",
      extension: { enabled: true, fee_pct: 10 },
      // v1.15.0 Story 5.9: most kod → uprawnienie — retencja unieważnia
      // STARY kod razem z uprawnieniem, w tej samej transakcji.
      voucher_code: "GP-TEST-RETENTION-001",
    })

    // 1. Start with an ACTIVE entitlement (post-ISSUED lifecycle step)
    const activeEntitlement = entitlement({
      state: EntitlementInstanceState.ACTIVE,
      created_at: originalIssuedAt,
      issued_at: originalIssuedAt,
      expires_at: originalExpiresAt,
      policy_snapshot: originalPolicy,
    })

    const { store, emit, workflow } = workflowWith([activeEntitlement])

    // 2. Issue retention
    const first = await workflow.issueRetention({
      entitlement_id: activeEntitlement.id,
      amount: 550,
      reason: "Customer requested refund; retention voucher offered.",
      reason_code: "RETENTION_OFFER",
      admin_user_id: "user_admin_001",
      now: retentionNow,
      idempotency_key: "entitlement:ent_original_001:retention",
    })

    // Old is VOIDED
    expect(store.get(activeEntitlement.id)?.state).toBe(
      EntitlementInstanceState.VOIDED
    )

    // New is ACTIVE, different code, same type, correct amount
    const retentionEnt = store.get(first.retention_entitlement_id)
    expect(retentionEnt?.state).toBe(EntitlementInstanceState.ACTIVE)
    expect(retentionEnt?.id).not.toBe(activeEntitlement.id)
    expect(first.amount).toBe(550)
    expect(retentionEnt?.entitlement_type).toBe(
      activeEntitlement.entitlement_type
    )
    // policy_snapshot is deep-equal (verbatim fallback) but a distinct object
    // v1.15.0 Story 5.9 review-fix (MEDIUM-1): snapshot następcy jest verbatim
    // WE WSZYSTKIM POZA `voucher_code` — następca dostaje własny, świeżo wydany
    // kod. Poprzednia asercja („deep-equal") betonowała stan, w którym klientka
    // dostawała kod przed chwilą unieważniony przez tę samą transakcję.
    expect(retentionEnt?.policy_snapshot).toEqual({
      ...(originalPolicy as Record<string, unknown>),
      voucher_code: retentionEnt?.id,
    })
    expect(retentionEnt?.policy_snapshot).not.toBe(originalPolicy)

    // 3. Idempotent re-trigger: same result, no duplicate, emit called once
    const second = await workflow.issueRetention({
      entitlement_id: activeEntitlement.id,
      amount: 550,
      reason: "Customer requested refund; retention voucher offered.",
      reason_code: "RETENTION_OFFER",
      admin_user_id: "user_admin_001",
      now: retentionNow,
      idempotency_key: "entitlement:ent_original_001:retention",
    })
    expect(second.retention_entitlement_id).toBe(first.retention_entitlement_id)
    expect(
      store.all().filter((r) => r.id !== activeEntitlement.id)
    ).toHaveLength(1)
    expect(store.outbox).toHaveLength(1)
    expect(emit).not.toHaveBeenCalled()
  })

  // retention_code != old code
  it("generates a retention code that differs from the original entitlement id", () => {
    const oldId = "ent_original_001"
    const idempotencyKey = `entitlement:${oldId}:retention`
    const code = generateRetentionEntitlementCode(oldId, idempotencyKey)
    expect(code).not.toBe(oldId)
    expect(code).toMatch(/^GP-[0-9A-F]{4}-[0-9A-F]{4}-[0-9A-F]{4}$/)
  })
})

// ===========================================================================
// v1.15.0 Story 5.9 review-fix cyklu 2 — C2-MEDIUM-1 / C2-MEDIUM-2
// ===========================================================================

describe("C2-MEDIUM-1 — kod następcy niesie kwotę RETENCJI, nie kwotę oryginału", () => {
  /**
   * Store in-memory nie trzyma `value_minor`, więc kwota jest mierzalna
   * WYŁĄCZNIE na producencie PG. Fake łapie parametry `INSERT INTO voucher`
   * i to one są dowodem — nie mapa atrapy.
   */
  function pgTxFake() {
    const calls: { sql: string; params: unknown[] }[] = []
    const client = {
      query: async (sql: string, params: unknown[] = []) => {
        calls.push({ sql, params })
        if (/INSERT INTO voucher/i.test(sql)) return { rows: [], rowCount: 1 }
        return { rows: [], rowCount: 0 }
      },
      release: () => undefined,
    }
    return { calls, client }
  }

  it("PG: `value_minor` klonu jest NADPISANE kwotą retencji (COALESCE($4, value_minor))", async () => {
    const { calls, client } = pgTxFake()
    const store = new PostgresIssueRetentionStore({
      connect: async () => client,
    } as never)

    const outcome = await store.withTransaction((tx) =>
      tx.issueSuccessorVoucherCode({
        from_code: "GP-OLD",
        to_code: "GP-NEW",
        value_minor: 22000,
        now: new Date("2026-06-01T00:00:00Z"),
      })
    )

    expect(outcome).toBe("issued")
    const insert = calls.find((c) => /INSERT INTO voucher/i.test(c.sql))!
    // Kwota JEST czwartym parametrem, a SQL bierze ją przed klonem.
    expect(insert.params[3]).toBe(22000)
    expect(insert.sql).toContain("COALESCE($4::integer, value_minor)")
  })

  it("PG: `value_minor: null` = przepisz z klonu (odzysk zgubionego kodu)", async () => {
    const { calls, client } = pgTxFake()
    const store = new PostgresIssueRetentionStore({
      connect: async () => client,
    } as never)

    await store.withTransaction((tx) =>
      tx.issueSuccessorVoucherCode({
        from_code: "GP-OLD",
        to_code: "GP-NEW",
        value_minor: null,
        now: new Date("2026-06-01T00:00:00Z"),
      })
    )

    const insert = calls.find((c) => /INSERT INTO voucher/i.test(c.sql))!
    expect(insert.params[3]).toBeNull()
  })

  it("kwota ułamkowa jest odrzucana PRZED zapisem (jedno wyrażenie dla obu nośników)", async () => {
    const old = entitlement()
    const { store, workflow } = workflowWith([old])

    await expect(
      workflow.issueRetention({
        entitlement_id: old.id,
        amount: 550.5,
        reason: "Kwota ułamkowa",
        admin_user_id: "user_admin_001",
      })
    ).rejects.toThrow(/minor units/)
    // Fail-closed PRZED efektem: stare uprawnienie nietknięte.
    expect(store.get(old.id)?.state).toBe("ACTIVE")
  })
})

describe("C2-MEDIUM-2 — brak cichego fallbacku do kodu unieważnionego w tej samej tx", () => {
  it("snapshot następcy NIGDY nie niesie starego kodu — stary jest `withdrawn`", async () => {
    const old = entitlement()
    const { store, workflow } = workflowWith([old])

    const result = await workflow.issueRetention({
      entitlement_id: old.id,
      amount: 550,
      reason: "Retencja",
      admin_user_id: "user_admin_001",
    })

    const next = store.get(result.retention_entitlement_id)!
    const snap = next.policy_snapshot as Record<string, unknown>
    expect(snap.voucher_code).toBe(result.retention_code)
    expect(snap.voucher_code).not.toBe("GP-TEST-RETENTION-001")
    // Stary kod jest unieważniony — gdyby snapshot na niego wskazywał,
    // aktywne uprawnienie wskazywałoby mostem 5.7 kod martwy.
    expect(store.getVoucherStatus("GP-TEST-RETENTION-001")).toBe("withdrawn")
    expect(store.getVoucherStatus(result.retention_code)).toBe("idle")
  })

  it("`source_missing` jest FAIL-CLOSED, nie fallbackiem (kontrola przeciwna do cichego no-opu)", async () => {
    // Uprawnienie niesie kod w snapshotcie, ale store nie zna tego kodu —
    // most złamany. Przed fixem wołający dostawał `false` i przepisywał STARY
    // kod do snapshotu następcy.
    const old = entitlement()
    const store = new InMemoryIssueRetentionStore([old])
    // Usuwamy wiersz kodu wprowadzony automatycznie przez konstruktor atrapy.
    ;(store as unknown as { codes: Map<string, string> }).codes.delete(
      "GP-TEST-RETENTION-001"
    )
    const workflow = new IssueRetentionWorkflow(store, {
      emit: jest.fn<() => Promise<void>>().mockResolvedValue(undefined),
    })

    await expect(
      workflow.issueRetention({
        entitlement_id: old.id,
        amount: 550,
        reason: "Most złamany",
        admin_user_id: "user_admin_001",
      })
    ).rejects.toThrow(/most kod|VoucherCodeBridgeMissing|SuccessorVoucherCodeBridge/)
  })
})

// v1.17.0 Story 4.3 (DW-15-308): producent wpisuje `scope.instance_id` WYŁĄCZNIE
// z GP_INSTANCE_ID (`requireRuntimeInstanceId`) — testy niosą instancję runtime.
const PREVIOUS_GP_INSTANCE_ID_4_3 = process.env.GP_INSTANCE_ID
beforeAll(() => {
  process.env.GP_INSTANCE_ID = "gp-test-4-3"
})
afterAll(() => {
  if (PREVIOUS_GP_INSTANCE_ID_4_3 === undefined) delete process.env.GP_INSTANCE_ID
  else process.env.GP_INSTANCE_ID = PREVIOUS_GP_INSTANCE_ID_4_3
})

describe("Story 4.3 (KU-59.2, KU-59.4, AD-78) — producent issue-retention", () => {
  it("koperta rynku: instance_id runtime; ADR-278 brak rynku ⇒ odmowa, zero retencji, rekord instancji", async () => {
    const withMarket = entitlement({ id: "ent_ret_43", market_id: "pl" })
    const a = workflowWith([withMarket])
    const r1 = await a.workflow.issueRetention({
      entitlement_id: withMarket.id, amount: 550, reason: "Retention (4.3).",
      admin_user_id: "user_admin_001", now: new Date("2026-05-16T10:00:00Z"),
      idempotency_key: "entitlement:ent_ret_43:retention",
    })
    expect(r1.event?.scope).toEqual({ instance_id: "gp-test-4-3", market_id: "pl" })
    expect(a.store.outbox).toHaveLength(1)
    expect(a.emit).not.toHaveBeenCalled()

    const noMarket = entitlement({ id: "ent_ret_44", market_id: null })
    const b = workflowWith([noMarket])
    await expect(b.workflow.issueRetention({
      entitlement_id: noMarket.id, amount: 550, reason: "Retention (ADR-278, bez rynku).",
      admin_user_id: "user_admin_001", now: new Date("2026-05-16T10:00:00Z"),
      idempotency_key: "entitlement:ent_ret_44:retention",
    })).rejects.toMatchObject({ error_code: "GP_STATE_CHANGE_MARKET_REQUIRED" })
    expect(b.emit).not.toHaveBeenCalled()
    expect(b.store.outbox).toHaveLength(0)
    expect(b.store.all()).toHaveLength(1)
    expect(b.store.get(noMarket.id)?.state).toBe("ACTIVE")
    expect(b.store.instanceScopedRecords).toEqual([expect.objectContaining({
      event_type: "issue_retention_refused_without_market",
      scope: { instance_id: "gp-test-4-3", market_id: null },
      payload: expect.objectContaining({ error_code: "GP_STATE_CHANGE_MARKET_REQUIRED" }),
    })])
  })
})


describe("Story 4.3 R-3 — transactional outbox failure", () => {
  it("rolls back old state, successor and code when durable event append fails", async () => {
    const old = entitlement()
    const store = new InMemoryIssueRetentionStore([old])
    const emit = jest.fn<() => Promise<void>>().mockResolvedValue(undefined)
    const brokenStore = {
      withTransaction<T>(fn: (tx: import("../workflows/issue-retention").IssueRetentionTx) => Promise<T>): Promise<T> {
        return store.withTransaction((tx) => fn(new Proxy(tx, {
          get(target, key, receiver) {
            if (key === "appendOutbox") return async () => { throw new Error("OUTBOX_WRITE_FAILED") }
            const value = Reflect.get(target, key, receiver)
            return typeof value === "function" ? value.bind(target) : value
          },
        })))
      },
    }
    const workflow = new IssueRetentionWorkflow(brokenStore, { emit })
    await expect(workflow.issueRetention({
      entitlement_id: old.id, reason: "outbox rollback", admin_user_id: "admin-test",
      amount: 550, now: new Date("2026-05-10T12:00:00Z"), idempotency_key: "r3-outbox-rollback",
    })).rejects.toThrow("OUTBOX_WRITE_FAILED")
    expect(store.get(old.id)?.state).toBe(EntitlementInstanceState.ACTIVE)
    expect(store.all()).toHaveLength(1)
    expect(store.outbox).toHaveLength(0)
    expect(store.instanceScopedRecords).toHaveLength(0)
    expect(emit).not.toHaveBeenCalled()
  })
})
