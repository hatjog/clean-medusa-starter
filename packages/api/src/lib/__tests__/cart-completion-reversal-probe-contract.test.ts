/** SQL contract checks only. Execution against the PG schema belongs to the
 * split-orders PG profile; no claim of S1-S4 proof from this unit test. */
import { DETECT_UNREVERSED_AUTHORIZATION_SQL as sql } from "../payment/cart-completion-authorization-guard"

it("probe excludes canceled and fully refunded payments before reporting", () => {
  expect(sql).toMatch(/LEFT JOIN payment p[\s\S]*p.payment_session_id = ps.id/)
  expect(sql).toContain("p.canceled_at IS NULL")
  expect(sql).toMatch(/SUM\(r.amount\)[\s\S]*r.deleted_at IS NULL[\s\S]*< COALESCE\(p.amount, ps.amount\)/)
})
it("probe deduplicates the open failure already written by the hook for this purchase and session", () => {
  expect(sql).toMatch(/NOT EXISTS[\s\S]*FROM money_path_compensation_failure f/)
  expect(sql).toContain("f.purchase_correlation_key = 'purchase:' || COALESCE(ps.data ->> 'id', ps.id)")
  expect(sql).toContain("f.stripe_event_id = 'cart:' || cpc.cart_id || ':' || ps.id")
  expect(sql).toContain("f.resolution_state IN ('open', 'recovery_in_progress')")
})
