import { spawnSync } from "node:child_process"
import { randomUUID } from "node:crypto"
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"

export const reports: Array<Record<string, any>> = []
export function runBootProbe(mode: string, extra: string[] = [], env: Record<string, string> = {}) {
  const dir = mkdtempSync(path.join(tmpdir(), "gp-story37-"))
  const out = path.join(dir, "runtime.json")
  const runId = randomUUID()
  const mutantIndex = extra.indexOf("--mutant")
  const mutant = mutantIndex >= 0 ? extra[mutantIndex + 1] : null
  let backend = path.join(__dirname, "../..")
  let loaderSource: string | undefined
  try {
    if (mutantIndex >= 0) {
      backend = path.join(dir, "backend")
      loaderSource = require("./copy-backend.cjs").copyBackend(path.join(__dirname, "../.."), backend, mutant)
      extra = extra.filter((_, index) => index !== mutantIndex && index !== mutantIndex + 1)
    }
    const result = spawnSync(process.execPath, [path.join(backend, "integration-tests/rls-hook-boot/boot-probe.cjs"), "--mode", mode,
      "--out", out, "--run-id", runId, ...extra], {
      cwd: backend, env: { ...process.env, ...env, GP_BOOT_PROBE_LOADER_SOURCE: loaderSource }, encoding: "utf8", timeout: 120_000,
    })
    // Never print subprocess stdout/stderr: foreign boot errors may contain URLs.
    if (result.error) throw new Error(`GP_BOOT_PROBE_PROCESS_FAILED:${(result.error as NodeJS.ErrnoException).code}`)
    const report = JSON.parse(readFileSync(out, "utf8"))
    reports.push({ ...report, mutant })
    expect(report.schema).toBe("gp.rls-hook-boot.runtime/2")
    expect(report.run_id).toBe(runId)
    expect(report.mode).toBe(mode)
    expect(result.status).toBe(report.verdict === "PASS" ? 0 : report.verdict === "NOT_MEASURED" ? 2 : 1)
    return report
  } finally { rmSync(dir, { recursive: true, force: true }) }
}
export function saveBootReports() {
  const out = process.env.GP_RLS_BOOT_EVIDENCE_OUT
  if (out) writeFileSync(out, JSON.stringify({ schema: "gp.rls-hook-boot.pg-evidence/1", reports }, null, 2) + "\n")
}
