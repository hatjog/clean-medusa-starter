/** ADR-253 §3: jeden stały INSERT-only statement, bez RETURNING/odczytu domeny.
 * CTE zapisuje istniejący DLQ i istniejący alert_delivery atomowo. */
export const REFUND_INGRESS_RECOVERY_SOURCE = "stripe-refund-ingress"
export const REFUND_INGRESS_RECOVERY_CODE = "GP_STRIPE_REFUND_OPS_RECOVERY"
export const REFUND_INGRESS_RECOVERY_REASONS = [
  "partial_refund_unsupported", "refund_amount_invalid", "refund_amount_or_currency_invalid",
  "refund_currency_missing", "refund_link_unresolved", "refund_market_outside_roster",
  "link_ambiguous", "order_not_found", "market_unresolved", "market_ambiguous",
  "refund_payment_intent_id_missing", "refund_redemptions_reversed_nonterminal",
  "refund_entitlement_transition_invalid",
] as const

export const REFUND_INGRESS_RECOVERY_SQL = `
WITH input AS MATERIALIZED (
  SELECT ?::text AS id, ?::text AS instance_id, ?::text AS event_id,
         ?::text AS subject_id, ?::text AS reason, ?::jsonb AS payload_ref,
         ?::timestamptz AS occurred_at, ?::text AS alert_id
), scoped AS MATERIALIZED (
  SELECT input.*, set_config('app.gp_instance_id', instance_id, true) AS applied_instance
    FROM input
), recovery AS (
  INSERT INTO mor_policy_dlq_entry (
    dlq_entry_id, instance_id, market_id, state, owner_type, owner_id, deadline,
    occurred_at, closure_path, provenance_kind, provenance_source, tier,
    classification, failure_mode, is_retryable, reason, source_job,
    event_class, event_id, subject_id, payload_ref
  ) SELECT id, instance_id, NULL, 'dlq_pending_ops_review', 'operator_role', 'ops-recovery',
    occurred_at + interval '24 hours', occurred_at, 'not_closed', 'runtime_observed',
    'stripe-refund-ingress', 'dlq_pending_ops_review', 'terminal', 'FM-71-DLQ-1',
    false, reason, 'stripe-refund-ingress', 'permanent_data_defect', event_id, subject_id, payload_ref
    FROM scoped ON CONFLICT DO NOTHING
)
INSERT INTO alert_delivery (
  alert_id, source, market_key, dedup_key, alert_day, alert_code, severity, payload,
  max_attempts, next_attempt_at
) SELECT alert_id, 'stripe-refund-ingress', '-', id, occurred_at::date,
  'GP_STRIPE_REFUND_OPS_RECOVERY', 'ERROR',
  jsonb_build_object('severity', 'ERROR', 'code', 'GP_STRIPE_REFUND_OPS_RECOVERY',
    'message', 'Zwrot Stripe wymaga decyzji ops; uprawnienia bez zmian.',
    'context', payload_ref || jsonb_build_object('dlq_entry_id', id,
      'instance_id', instance_id, 'market_id', NULL, 'owner', 'operator_role:ops-recovery')),
  8, occurred_at FROM scoped ON CONFLICT DO NOTHING
`
