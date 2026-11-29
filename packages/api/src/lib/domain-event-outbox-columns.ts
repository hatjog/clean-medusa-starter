/** Wspólny kontrakt kolumn zmiennych outboxu (AD-55, Story 4.2). */
export const DOMAIN_EVENT_OUTBOX_DELIVERY_COLUMNS = [
  "delivery_state",
  "attempt_count",
  "next_attempt_at",
  "last_error_code",
  "delivered_at",
] as const
