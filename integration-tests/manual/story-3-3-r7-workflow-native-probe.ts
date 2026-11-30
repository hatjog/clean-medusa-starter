import assert from "node:assert/strict"
import fs from "node:fs"
import { ExecArgs } from "@medusajs/framework/types"
import { ContainerRegistrationKeys, Modules } from "@medusajs/framework/utils"
import { isRlsPoolHookInstalled } from "../../packages/api/src/lib/rls-pool-hook"

/** KU-79.12: sesja główna, izolowany proces exec gp-test po r8. */
export default async function workflowNativeProbe({ container }: ExecArgs) {
  assert(process.env.GP_R7_WORKFLOW_EVIDENCE, "GP_R7_WORKFLOW_EVIDENCE is required")
  assert.equal(process.env.GP_INSTANCE_ID, "gp-test")
  assert(new URL(process.env.DATABASE_URL!).pathname.endsWith("_test"))
  assert(isRlsPoolHookInstalled(container.resolve(ContainerRegistrationKeys.PG_CONNECTION)), "NEEDS-LIVE-RUN: arm the hook through ADR-276 F4 first")
  const engine: any = container.resolve(Modules.WORKFLOW_ENGINE)
  const storage = engine.__container__.inMemoryDistributedTransactionStorage
  assert.equal(storage.constructor.name, "InMemoryDistributedTransactionStorage")
  const service = storage.workflowExecutionService_
  const connection = engine.__container__.manager.getConnection()
  const suffix = `${process.pid}_${Date.now()}`
  const ids = ["expired", "retained", "active"].map(kind => `gp_r7_${kind}_${suffix}`)
  let measured: unknown
  try {
    await service.upsert(ids.map((run_id, i) => ({ workflow_id: `gp_r7_${suffix}`, transaction_id: run_id, run_id,
      execution: {}, context: {}, state: i === 2 ? "invoking" : "done", retention_time: i === 1 ? 3600 : 1 })))
    await connection.execute("UPDATE public.workflow_execution SET updated_at = CURRENT_TIMESTAMP - INTERVAL '10 seconds' WHERE run_id IN (?, ?, ?)", ids)
    const rows = await connection.execute("SELECT current_user, current_setting('application_name') AS application_name")
    assert.equal(rows[0].current_user, "gp_workflow_engine")
    assert.equal(rows[0].application_name, "gp-workflow-engine")
    measured = rows[0]
    // Natywna retencja obejmuje wszystkie wygasłe wpisy, tak jak okresowy cleaner.
    await storage.clearExpiredExecutions()
    const remaining = await connection.execute("SELECT run_id FROM public.workflow_execution WHERE run_id IN (?, ?, ?) ORDER BY run_id", ids)
    assert.deepEqual(remaining.map((r: any) => r.run_id).sort(), ids.slice(1).sort())
  } finally { await service.delete({ run_id: ids }) }
  fs.writeFileSync(process.env.GP_R7_WORKFLOW_EVIDENCE, JSON.stringify({ status: "PASS", measured,
    expired_removed: true, unexpired_and_active_preserved: true, fixtures_cleaned: true }, null, 2) + "\n")
}
