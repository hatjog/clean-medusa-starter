import { defineMiddlewares } from "@medusajs/framework/http"
import { cartCompletionAuthorizationGuardMiddleware } from "../../../../packages/api/src/api/middlewares/cart-completion-authorization-guard"

export default defineMiddlewares({
  routes: [{
    matcher: "/store/carts/:id/complete",
    method: "POST",
    middlewares: [cartCompletionAuthorizationGuardMiddleware],
  }],
})
