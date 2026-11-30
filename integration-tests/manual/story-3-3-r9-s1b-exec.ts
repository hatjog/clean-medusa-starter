import { ExecArgs } from "@medusajs/framework/types"
import { ContainerRegistrationKeys } from "@medusajs/framework/utils"

/** exec wykonuje boot/F5 bez zapisu danych biznesowych. */
export default async function s1bExec({ container }: ExecArgs) {
  // W built procesie sprawdzamy tę samą kopię modułu co F4, bez drugiego WeakSet ze źródeł.
  const { isRlsPoolHookInstalled } = require(require("node:path").resolve(process.cwd(), "packages/api/src/lib/rls-pool-hook"))
  if (!isRlsPoolHookInstalled(container.resolve(ContainerRegistrationKeys.PG_CONNECTION))) {
    throw new Error("GP_S1B_EXEC_HOOK_MISSING")
  }
  process.stdout.write("GP_S1B_EXEC_HOOK_CONFIRMED\n")
}
