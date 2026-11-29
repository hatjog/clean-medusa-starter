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
import { afterEach, describe, expect, it } from "@jest/globals"
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"

import { checkBootInstanceIdentity, enforceBootInstanceIdentity, evaluateBootInstanceIdentity } from "../../lib/boot/instance-identity-guard"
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


describe("Story 4.3 R-7 — boot porównuje konfigurację GP, nawet gdy env = DB", () => {
  const fixtures: string[] = []
  afterEach(() => fixtures.splice(0).forEach((root) => rmSync(root, { recursive: true, force: true })))

  function configuration(document: string) {
    const root = mkdtempSync(path.join(tmpdir(), "gp-boot-config-"))
    fixtures.push(root)
    mkdirSync(path.join(root, "gp-test"))
    writeFileSync(path.join(root, "gp-test", "instance.yaml"), document)
    return { GP_INSTANCE_ID: "gp-test", GP_CONFIG_ROOT: root }
  }
  const marker = () => [{ variable: "DATABASE_URL", ok: true as const, instance_id: "gp-test" }]

  it("env = DB = gp-test, konfiguracja = gp-dev ⇒ BOOT_INSTANCE_IDENTITY_MISMATCH", () => {
    const read = jest.fn(marker)
    const verdict = checkBootInstanceIdentity(configuration("instance_id: gp-dev\n"), read)
    expect(read).not.toHaveBeenCalled()
    expect(verdict).toMatchObject({ allowed: false, code: "BOOT_INSTANCE_IDENTITY_MISMATCH" })
    expect((verdict as { detail: string }).detail).toContain("instance.yaml")
  })

  it("kontrola dodatnia: konfiguracja = env = DB ⇒ start dozwolony", () => {
    expect(checkBootInstanceIdentity(configuration("instance_id: gp-test\n"), marker).allowed).toBe(true)
  })

  it("jawna konfiguracja bez instance_id albo niepoprawny YAML ⇒ nazwana odmowa", () => {
    for (const document of ["markets: []\n", "instance_id: [\n"]) {
      expect(checkBootInstanceIdentity(configuration(document), marker)).toMatchObject({
        allowed: false, code: "BOOT_INSTANCE_CONFIG_UNREADABLE",
      })
    }
  })

  it("rzeczywiste wejście enforce odmawia przed odczytem DB i kończy proces rc=1", () => {
    const env = configuration("instance_id: gp-dev\n")
    const err: string[] = []
    const stopped = new Error("boot stopped")
    const exit = jest.fn((): never => { throw stopped })
    expect(() => enforceBootInstanceIdentity(env, exit, { write: (s) => err.push(s) })).toThrow(stopped)
    expect(exit).toHaveBeenCalledWith(1)
    expect(err.join("")).toContain("backend start REFUSED [BOOT_INSTANCE_IDENTITY_MISMATCH]")
  })
})
