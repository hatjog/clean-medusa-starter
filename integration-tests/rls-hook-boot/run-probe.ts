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
  try {
    const result = spawnSync(process.execPath, [path.join(__dirname, "boot-probe.cjs"), "--mode", mode,
      "--out", out, "--run-id", runId, ...extra], {
      cwd: path.join(__dirname, "../.."), env: { ...process.env, ...env }, encoding: "utf8", timeout: 120_000,
    })
    // Never print subprocess stdout/stderr: foreign boot errors may contain URLs.
    if (result.error) throw new Error(`GP_BOOT_PROBE_PROCESS_FAILED:${(result.error as NodeJS.ErrnoException).code}`)
    const report = JSON.parse(readFileSync(out, "utf8"))
    reports.push(report)
    expect(report.schema).toBe("gp.rls-hook-boot.runtime/1")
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
