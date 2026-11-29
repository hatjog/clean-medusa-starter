/**
 * runtime-instance-identity-boot.unit.spec.ts — v1.17.0 Story 4.3 AC5 (KU-59.6).
 *
 * Proces, w którym GP_INSTANCE_ID ≠ gp_meta.stack_marker.instance_id, odmawia startu
 * (strażnik `lib/boot/instance-identity-guard.ts`, Story 1.3). Ten test wiąże ten
 * strażnik z tożsamością producenta kopert (`requireRuntimeInstanceId`): instancja,
 * którą producent wpisze do `scope.instance_id`, jest tą samą, którą strażnik startu
 * porównuje ze znacznikiem bazy — więc koperta z obcą tożsamością nie powstanie
 * w procesie, który wystartował.
 */
import { describe, expect, it } from "@jest/globals"

import { evaluateBootInstanceIdentity } from "../../lib/boot/instance-identity-guard"
import { requireRuntimeInstanceId } from "../../lib/runtime-instance-identity"

describe("Story 4.3 AC5 (KU-59.6) — start odmawia przy rozjeździe GP_INSTANCE_ID vs gp_meta", () => {
  it("GP_INSTANCE_ID ≠ gp_meta.instance_id ⇒ BOOT_INSTANCE_IDENTITY_MISMATCH", () => {
    const v = evaluateBootInstanceIdentity("gp-dev", [
      { variable: "DATABASE_URL", ok: true, instance_id: "gp-test" },
    ])
    expect(v).toMatchObject({ allowed: false, code: "BOOT_INSTANCE_IDENTITY_MISMATCH" })
  })

  it("kontrola dodatnia: zgodna instancja startuje i jest tą, którą wpisze producent", () => {
    const env = "gp-test"
    const v = evaluateBootInstanceIdentity(env, [{ variable: "DATABASE_URL", ok: true, instance_id: "gp-test" }])
    expect(v.allowed).toBe(true)
    expect(requireRuntimeInstanceId("producer", env)).toBe("gp-test")
  })

  it("brak GP_INSTANCE_ID przy znaczniku bazy ⇒ odmowa startu (bez domyślki)", () => {
    const v = evaluateBootInstanceIdentity(undefined, [{ variable: "DATABASE_URL", ok: true, instance_id: "gp-test" }])
    expect(v.allowed).toBe(false)
    expect(() => requireRuntimeInstanceId("producer", "")).toThrow(/GP_INSTANCE_ID/)
  })
})
