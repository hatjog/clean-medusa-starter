import assert from "node:assert/strict"
import fs from "node:fs"
import { ExecArgs } from "@medusajs/framework/types"
import { ContainerRegistrationKeys, Modules } from "@medusajs/framework/utils"
import { isRlsPoolHookInstalled } from "../../packages/api/src/lib/rls-pool-hook"

/** KU-79.8: wykonuje sesja główna po r8, na gp-test z uzbrojonym hookiem. */
export default async function authNativeProbe({ container }: ExecArgs) {
  assert(process.env.GP_R7_AUTH_EVIDENCE, "GP_R7_AUTH_EVIDENCE is required")
  assert.equal(process.env.GP_INSTANCE_ID, "gp-test")
  assert(new URL(process.env.DATABASE_URL!).pathname.endsWith("_test"))
  assert(isRlsPoolHookInstalled(container.resolve(ContainerRegistrationKeys.PG_CONNECTION)), "NEEDS-LIVE-RUN: arm the hook through ADR-276 F4 first")
  const auth: any = container.resolve(Modules.AUTH)
  const manager = auth.__container__.manager
  const measure = async () => {
    const rows = await manager.getConnection().execute("SELECT current_user, current_setting('application_name') AS application_name")
    assert.equal(rows[0].current_user, "gp_auth_identity")
    assert.equal(rows[0].application_name, "gp-auth-identity")
    return rows[0]
  }
  const identities: string[] = [], results: unknown[] = []
  try {
    for (const actor of ["customer", "seller", "user"]) {
      const email = `r7-${actor}-${Date.now()}@example.invalid`
      const first = await auth.register("emailpass", { body: { email, password: "test-only-password" } })
      assert.equal(first.success, true); identities.push(first.authIdentity.id)
      const afterRegister = await measure()
      const update = await auth.updateProvider("emailpass", { entity_id: email, password: "test-only-updated-password" })
      assert.equal(update.success, true)
      const afterUpdate = await measure()
      const login = await auth.authenticate("emailpass", { body: { email, password: "test-only-updated-password" } })
      assert.equal(login.success, true)
      results.push({ actor, afterRegister, afterUpdate, native_register_update_authenticate: "PASS" })
    }
  } finally {
    if (identities.length) await auth.deleteAuthIdentities(identities)
  }
  fs.writeFileSync(process.env.GP_R7_AUTH_EVIDENCE!, JSON.stringify({ status: "PASS", identities_cleaned: true, results }, null, 2) + "\n")
}
