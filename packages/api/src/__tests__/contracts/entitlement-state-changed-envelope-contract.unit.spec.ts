/**
 * entitlement-state-changed-envelope-contract.unit.spec.ts — v1.16.0 Story 11.2 AC1
 * (ADR-240, DW-15-183).
 *
 * Przykłady `gp.entitlements.entitlement_state_changed.v1` (bieżący i koperta
 * zastana) przechodzą schemę envelope.v1 + schemę payloadu, a ich semantyka
 * tożsamości jest zgodna z regułą konsumenta:
 *   - przykład bieżący: `scope.instance_id` = instancja runtime ≠ entitlement id,
 *   - przykład zastany: `scope.instance_id` = `payload.entitlement_id`
 *     (kompatybilność historyczna, `legacy_entitlement_scoped`).
 * Brak pliku kontraktu to FAIL, nie skip.
 */
import fs from "node:fs"
import path from "node:path"

import {
  classifyEnvelopeInstance,
  LEGACY_ENTITLEMENT_SCOPED_CUTOFF_AT,
} from "../../lib/runtime-instance-identity"
import { LiteValidator, type JsonSchema } from "./json-schema-lite"

const REPO_ROOT = path.resolve(__dirname, "../../../../../../..")
const EVENTS = path.join(REPO_ROOT, "specs/contracts/events")

function readJson<T = unknown>(rel: string): T {
  const file = path.join(EVENTS, rel)
  if (!fs.existsSync(file)) {
    throw new Error(`Brak kontraktu ${file} — test kontraktu bez kontraktu nie ma prawa być zielony`)
  }
  return JSON.parse(fs.readFileSync(file, "utf8")) as T
}

type Envelope = {
  occurred_at: string
  event_type: string
  scope: { instance_id: string; market_id: string }
  payload: { entitlement_id: string }
}

const ENVELOPE = "envelope.v1.schema.json"
const PAYLOAD = "gp.entitlements.entitlement_state_changed.v1.schema.json"
const validator = new LiteValidator({
  [ENVELOPE]: readJson<JsonSchema>(`schemas/${ENVELOPE}`),
  [PAYLOAD]: readJson<JsonSchema>(`schemas/payloads/${PAYLOAD}`),
})
const current = readJson<Envelope>(
  "examples/gp.entitlements.entitlement_state_changed.v1.example.json"
)
const legacy = readJson<Envelope>(
  "examples/gp.entitlements.entitlement_state_changed.v1.legacy-entitlement-scoped.example.json"
)

describe("Story 11.2 — kontrakt koperty entitlement_state_changed (ADR-240)", () => {
  it.each([
    ["bieżący", current],
    ["zastany", legacy],
  ])("przykład %s przechodzi envelope.v1 i schemę payloadu", (_name, example) => {
    expect(validator.validate(ENVELOPE, example)).toEqual([])
    expect(validator.validate(PAYLOAD, example.payload)).toEqual([])
    expect(example.event_type).toBe("gp.entitlements.entitlement_state_changed.v1")
  })

  it("przykład bieżący: instance_id to instancja runtime, entitlement id we własnym polu", () => {
    expect(current.scope.instance_id).not.toBe(current.payload.entitlement_id)
    expect(
      classifyEnvelopeInstance({
        envelope_instance_id: current.scope.instance_id,
        entitlement_id: current.payload.entitlement_id,
        runtime_instance_id: current.scope.instance_id,
      })
    ).toBe("match")
  })

  it("przykład zastany jest rozpoznany wg zasady kompatybilności historycznej", () => {
    expect(legacy.scope.instance_id).toBe(legacy.payload.entitlement_id)
    expect(
      classifyEnvelopeInstance({
        envelope_instance_id: legacy.scope.instance_id,
        entitlement_id: legacy.payload.entitlement_id,
        runtime_instance_id: current.scope.instance_id,
        occurred_at: legacy.occurred_at,
      })
    ).toBe("legacy_entitlement_scoped")
  })

  it("okno kompatybilności ma nazwany koniec zapisany w kontrakcie (review R-3/R-4)", () => {
    const schema = readJson<{
      properties: { scope: { properties: { instance_id: { description?: string } } } }
    }>(`schemas/${ENVELOPE}`)
    const description = schema.properties.scope.properties.instance_id.description ?? ""
    expect(description).toContain(LEGACY_ENTITLEMENT_SCOPED_CUTOFF_AT)
    // Ta sama koperta zastana, ale z occurred_at w punkcie odcięcia = odmowa.
    expect(
      classifyEnvelopeInstance({
        envelope_instance_id: legacy.scope.instance_id,
        entitlement_id: legacy.payload.entitlement_id,
        runtime_instance_id: current.scope.instance_id,
        occurred_at: LEGACY_ENTITLEMENT_SCOPED_CUTOFF_AT,
      })
    ).toBe("mismatch")
  })

  it("schema opisuje lifecycle i kompatybilność historyczną scope.instance_id", () => {
    const schema = readJson<{
      properties: { scope: { properties: { instance_id: { description?: string } } } }
    }>(`schemas/${ENVELOPE}`)
    const description = schema.properties.scope.properties.instance_id.description ?? ""
    expect(description).toContain("GP_INSTANCE_ID")
    expect(description).toContain("ADR-240")
    expect(description).toMatch(/Lifecycle/)
    expect(description).toMatch(/Kompatybilność historyczna/)
  })

  it("kontrola ujemna: koperta bez scope.instance_id nie przechodzi envelope.v1", () => {
    const broken = { ...current, scope: { market_id: current.scope.market_id } }
    expect(validator.validate(ENVELOPE, broken)).not.toEqual([])
  })
})

// ── v1.17.0 Story 4.3 (AD-59, KU-59.1/KU-59.2, DW-15-308, DW-15-319) ─────────
import {
  buildTransitionEnvelopes,
  emitTransitionEventAfterCommit,
  isTransitionEventOutboxed,
  wireEntitlementTransitionPersisted,
  type TransitionEventEnvelope,
} from "../../modules/voucher/entitlement-transition-wiring"
import { EntitlementInstanceState } from "../../modules/voucher/models/entitlement"
import { validateOutboxEnvelope } from "../../modules/voucher/domain-event-outbox"
import { appendStateEventOnClient } from "../../modules/voucher/state-event-producer"
import { requireRuntimeInstanceId } from "../../lib/runtime-instance-identity"

const SRC = path.resolve(__dirname, "../..")
/** Inwentarz producentów z zakresu Story 4.3 (evidence/4-3/producer-inventory.json). */
const PRODUCERS = [
  "modules/voucher/workflows/refund-entitlement.ts",
  "modules/voucher/workflows/redeem-entitlement.ts",
  "modules/voucher/workflows/redeem-partial-entitlement.ts",
  "modules/voucher/workflows/expire-entitlement.ts",
  "modules/voucher/workflows/reissue-lost-code.ts",
  "modules/voucher/workflows/issue-retention.ts",
  "modules/voucher/entitlement-transfer.ts",
  "workflows/payment/stripe-payment-audit.ts",
]

function transitionInput(instanceId: string) {
  return {
    from: EntitlementInstanceState.ACTIVE,
    to: EntitlementInstanceState.REDEMPTION_REQUESTED,
    entitlement_id: "ent_43",
    scope: { instance_id: instanceId, market_id: "bonbeauty" },
    actor: "system" as const,
    occurred_at: "2026-11-29T10:00:00.000Z",
    transition_seq: "seq-43",
  }
}

describe("Story 4.3 — producenci zmiany stanu emitują kopertę w kontrakcie", () => {
  it("koperta producenta z instancją runtime przechodzi envelope.v1 + payload i walidację outboxu", () => {
    const { event } = buildTransitionEnvelopes(
      transitionInput(requireRuntimeInstanceId("t", "gp-test")),
      new Date("2026-11-29T10:00:00.000Z")
    )
    expect(validator.validate(ENVELOPE, event)).toEqual([])
    expect(validator.validate(PAYLOAD, event.payload)).toEqual([])
    expect(() => validateOutboxEnvelope(event)).not.toThrow()
    expect(event.scope.instance_id).toBe("gp-test")
  })

  it("KU-59.1: zapis w outboxie w tx producenta, bez drugiego (bezpośredniego) emitu", async () => {
    const outbox: TransitionEventEnvelope[] = []
    const { event } = await wireEntitlementTransitionPersisted(
      { appendAudit: async () => undefined, appendOutbox: async (e) => void outbox.push(e) },
      transitionInput("gp-test")
    )
    expect(outbox).toEqual([event])
    expect(isTransitionEventOutboxed(event)).toBe(true)
    const emit = jest.fn(async () => undefined)
    expect(await emitTransitionEventAfterCommit(emit, event)).toBe(false)
    expect(emit).not.toHaveBeenCalled()
  })

  it("kontrola: bez outboxu koperta jest emitowana po commit (zastana ścieżka)", async () => {
    const { event } = await wireEntitlementTransitionPersisted(
      { appendAudit: async () => undefined },
      transitionInput("gp-test")
    )
    const emit = jest.fn(async () => undefined)
    await emitTransitionEventAfterCommit(emit, event)
    expect(emit).toHaveBeenCalledWith(event)
  })

  it("adapter klienta pg: INSERT outboxu w dialekcie $N, w tej samej transakcji", async () => {
    const calls: Array<{ text: string; values: readonly unknown[] }> = []
    const client = {
      query: async (text: string, values: readonly unknown[] = []) => {
        calls.push({ text, values })
        return { rows: [{ outbox_id: values[0] }] }
      },
    }
    const { event } = buildTransitionEnvelopes(transitionInput("gp-test"), new Date("2026-11-29T10:00:00.000Z"))
    const out = await appendStateEventOnClient(client, event)
    expect(out.inserted).toBe(true)
    expect(calls).toHaveLength(1)
    expect(calls[0]!.text).toMatch(/INSERT INTO domain_event_outbox/)
    expect(calls[0]!.text).toMatch(/\$8::timestamptz/)
    expect(calls[0]!.text).not.toMatch(/\?/)
    expect(calls[0]!.values[1]).toBe("gp-test")
  })

  it("KU-59.2: inwentarz producentów — 0 wpisów instance_id: ent.id / \"gp-dev\"; każdy używa requireRuntimeInstanceId", () => {
    for (const rel of PRODUCERS) {
      const code = fs.readFileSync(path.join(SRC, rel), "utf8")
      expect({ rel, entId: /instance_id:\s*(?:ent|row|args\.old)\.id\b/.test(code) }).toEqual({ rel, entId: false })
      expect({ rel, gpDev: /instance_id:\s*["']gp-dev["']/.test(code) }).toEqual({ rel, gpDev: false })
      expect({ rel, runtime: code.includes("requireRuntimeInstanceId(") }).toEqual({ rel, runtime: true })
    }
  })
})
