import { readAdminCoreRollout } from "../api/middlewares/admin-core"

/** ADR-277: one boot record even when runtime registry capture is disabled. */
export default async function adminCoreRolloutLoader(): Promise<void> {
  console.info(`[boot] admin_core_rollout=${readAdminCoreRollout()}`)
}
