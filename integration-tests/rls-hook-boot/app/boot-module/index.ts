import { Module } from "@medusajs/framework/utils"
import registerStoreKeyMarketContextHookLoader from "../../../../packages/api/src/modules/voucher/loaders/register-store-key-market-context-hook"
import installRlsHookOnBootLoader from "../../../../packages/api/src/modules/voucher/loaders/install-rls-hook-on-boot"

// MedusaAppLoader wykonuje rzeczywiste loadery GP. Żaden callback F2–F5
// nie jest wywoływany przez test ani przez ten moduł fixture.
class BootProofService {}
export default {
  ...Module("boot_proof", { service: BootProofService, loaders: [registerStoreKeyMarketContextHookLoader, installRlsHookOnBootLoader] }),
  runMigrations: async () => [],
  revertMigration: async () => [],
}
