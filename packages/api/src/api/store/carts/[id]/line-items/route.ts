import { POST as addLineItem } from "@medusajs/medusa/api/store/carts/[id]/line-items/route"
import { runVoucherLineQuantityGuardedHandler } from "../../../../middlewares/voucher-line-quantity-guard"

// Keep native validation, workflow and response; the lock follows the promise.
export const POST: typeof addLineItem = async (req, res) => {
  await runVoucherLineQuantityGuardedHandler(req, res, () => addLineItem(req, res))
}
