import { ExecArgs } from "@medusajs/framework/types"
import { ContainerRegistrationKeys } from "@medusajs/framework/utils"
import { isRlsPoolHookInstalled } from "../../packages/api/src/lib/rls-pool-hook"

/** exec wykonuje boot/F5 bez zapisu danych biznesowych. */
export default async function s1bExec({ container }: ExecArgs) {
  if (!isRlsPoolHookInstalled(container.resolve(ContainerRegistrationKeys.PG_CONNECTION))) {
    throw new Error("GP_S1B_EXEC_HOOK_MISSING")
  }
  process.stdout.write("GP_S1B_EXEC_HOOK_CONFIRMED\n")
}
