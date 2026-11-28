/**
 * Run through Medusa exec so the proof uses the hooked PG_CONNECTION pool:
 * GP_INSTANCE_ID=gp-test GP_MARKET_ID=bonbeauty GP_STORY_1_10_PROOF_OUT=<output.json>
 * pnpm exec medusa exec ./packages/api/src/scripts/story-1-10-voucher-delivery-proof.ts
 * Existing GP_STORY_1_10_DELIVERY_PROOF_PATH remains an explicit output alias.
 * There is no default output under a closed release and no standalone DB pool.
 */
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import type { ExecArgs } from "@medusajs/framework/types";
import { ContainerRegistrationKeys } from "@medusajs/framework/utils";
import type { Knex } from "knex";
import { withMedusaExecMarketContext } from "../lib/medusa-exec-market-context";
import { requireMarketContext } from "../lib/system-market-context";

import { PgAuditAdapter } from "../modules/voucher-pii/adapters/pg-audit";
import { PgDeliveryAdapter } from "../modules/voucher-pii/adapters/pg-delivery";
import { PgVoucherPiiAdapter } from "../modules/voucher-pii/adapters/pg-pii";
import { createInProcessIdempotencyPort } from "../modules/voucher-pii/adapters/pg-idempotency";
import { createInProcessRateLimitPort } from "../modules/voucher-pii/adapters/in-memory-rate-limit";
import { MedusaNotificationDispatchAdapter } from "../modules/voucher-pii/adapters/medusa-notification-dispatch";
import { VoucherPiiService } from "../modules/voucher-pii/voucher-pii.service";
import type { EventEmitterPort } from "../modules/voucher-pii";

const ORDER_ID =
  process.env.GP_STORY_1_10_ORDER_ID ?? "order_01KRRYF2KNNG0V6AYZWRN0H6T4";
const ENTITLEMENT_ID =
  process.env.GP_STORY_1_10_ENTITLEMENT_ID ?? "ent_616d23617a72daec76c10aa6";
const LOCALE = process.env.GP_STORY_1_10_LOCALE ?? "pl";
const REQUEST_ID =
  process.env.GP_STORY_1_10_REQUEST_ID ??
  `story-1-10-voucher-delivery-proof:${ORDER_ID}`;
const OUT_PATH =
  process.env.GP_STORY_1_10_PROOF_OUT ?? process.env.GP_STORY_1_10_DELIVERY_PROOF_PATH;

/**
 * Scope „bez kontenera Medusy" — skrypt biegnie przez `ts-node`, nie przez
 * `medusa exec`, więc modułu Notification NIE DA SIĘ tu rozwiązać. Nazwana stała
 * zamiast anonimowego literału, żeby intencja była czytelna w miejscu użycia
 * (R-2.2-M3).
 */
const NO_MEDUSA_CONTAINER_SCOPE = { resolve: () => undefined };
/** Znacznik semantyki artefaktu proof po Story 2.2 (patrz komentarz przy użyciu). */
const NOTIFICATION_DISPATCH_MODE =
  "degraded_only:no_medusa_container (Story 2.2 — `dispatched` nieosiągalne z tego skryptu)";

class CapturingEvents implements EventEmitterPort {
  events: Array<{ event_type: string; market_id: string; payload: Record<string, unknown> }> = [];

  async emit(event: {
    event_type: string;
    market_id: string;
    payload: Record<string, unknown>;
  }): Promise<void> {
    this.events.push(event);
  }
}

type ExistingProofRow = {
  delivery_decision_id: string;
  consent_audit_id: string;
  recipient_pii_id: string | null;
  market_id: string;
  outcome: string;
  dispatched_at: Date | string | null;
  provider_ref: string | null;
  latency_ms: number | null;
  delivery_created_at: Date | string;
};

function safeEvent(event: {
  event_type: string;
  market_id: string;
  payload: Record<string, unknown>;
}) {
  return {
    event_type: event.event_type,
    market_id: event.market_id,
    payload_keys: Object.keys(event.payload).sort(),
  };
}

async function voucherDeliveryProof({ container }: ExecArgs) {
  if (!OUT_PATH) throw new Error("GP_STORY_1_10_PROOF_OUT is required; proof must not write a closed release");
  const db = container.resolve(ContainerRegistrationKeys.PG_CONNECTION) as Knex;
  const marketId = requireMarketContext("story-1-10-voucher-delivery-proof").market_id;
    const existing = await db("voucher_delivery_decision as d")
      .join("voucher_pii_consent_audit as a", "a.id", "d.consent_audit_id")
      .select<ExistingProofRow[]>([
        "d.id as delivery_decision_id",
        "d.consent_audit_id as consent_audit_id",
        db.raw("a.payload->>'recipient_pii_id' as recipient_pii_id"),
        "d.market_id as market_id",
        "d.outcome as outcome",
        "d.dispatched_at as dispatched_at",
        "d.provider_ref as provider_ref",
        "d.latency_ms as latency_ms",
        "d.created_at as delivery_created_at",
      ])
      .where("d.market_id", marketId)
      .whereRaw("a.payload->>'order_id' = ?", [ORDER_ID])
      .orderBy("d.created_at", "desc")
      .first();

    const events = new CapturingEvents();
    const service = new VoucherPiiService({
      pii: new PgVoucherPiiAdapter(db),
      audit: new PgAuditAdapter(db),
      delivery: new PgDeliveryAdapter(db),
      events,
      idempotency: createInProcessIdempotencyPort(),
      rateLimit: createInProcessRateLimitPort(),
      // Story 2.2 (AC4): Step 3 idzie przez Modules.NOTIFICATION.
      //
      // R-2.2-M3 — ZAPIS ZGODNY Z KODEM (poprzedni komentarz opisywał zachowanie
      // warunkowe, którego tu nie ma): ten skrypt biegnie przez `ts-node` z gołym
      // knexem, BEZ kontenera Medusy, więc scope jest stałą zwracającą `undefined`
      // i `resolveNotificationModule()` rzuca ZAWSZE
      // (`VOUCHER_DELIVERY_NOTIFICATION_MODULE_UNAVAILABLE`).
      // Konsekwencja dla konsumenta artefaktu: od v1.14.0 proof Story 1.10 dowodzi
      // WYŁĄCZNIE ścieżki degradacyjnej (`dlq_provider_failed`) — `dispatched` jest
      // z tego skryptu nieosiągalne. Jest to zaznaczone w samym artefakcie
      // (`notification_dispatch_mode`), żeby nie dało się go odczytać jako regresji.
      notifications: new MedusaNotificationDispatchAdapter(
        NO_MEDUSA_CONTAINER_SCOPE,
        db
      ),
    });

    let consentAuditId = existing?.consent_audit_id;
    let deliveryDecisionId = existing?.delivery_decision_id;
    let recipientPiiId = existing?.recipient_pii_id ?? undefined;
    let reusedExisting = Boolean(existing);

    if (!existing) {
      const consent = await service.recordConsentTransaction({
        market_id: marketId,
        order_id: ORDER_ID,
        entitlement_id: ENTITLEMENT_ID,
        recipient_email: null,
        recipient_phone: null,
        locale: LOCALE,
        is_gift: false,
        request_id: REQUEST_ID,
      });
      consentAuditId = consent.consent_audit_id;
      deliveryDecisionId = consent.delivery_decision_id;
      recipientPiiId = consent.recipient_pii_id;
      reusedExisting = false;
    }

    if (!consentAuditId || !deliveryDecisionId || !recipientPiiId) {
      throw new Error("Cannot resolve consent/delivery identifiers for proof run");
    }

    const current = await db("voucher_delivery_decision")
      .where({ id: deliveryDecisionId })
      .first();

    if (current?.outcome !== "dispatched") {
      await service.executeDeliveryStep({
        consent_audit_id: consentAuditId,
        market_id: marketId,
        recipient_id: recipientPiiId,
        request_id: REQUEST_ID,
        delivery_decision_id: deliveryDecisionId,
        delivery_attempt_n: Number(current?.delivery_attempt_n ?? 0),
      });
    }

    const proof = await db("voucher_delivery_decision as d")
      .join("voucher_pii_consent_audit as a", "a.id", "d.consent_audit_id")
      .select([
        "d.id as delivery_decision_id",
        "d.consent_audit_id as consent_audit_id",
        db.raw("a.payload->>'recipient_pii_id' as recipient_pii_id"),
        "d.market_id as market_id",
        "d.delivery_attempt_n as delivery_attempt_n",
        "d.outcome as outcome",
        "d.dispatched_at as dispatched_at",
        "d.provider_ref as provider_ref",
        "d.latency_ms as latency_ms",
        "d.created_at as delivery_created_at",
      ])
      .where("d.id", deliveryDecisionId)
      .first();

    const auditRows = await db("voucher_pii_consent_audit")
      .select(["id", "market_id", "payload", "created_at"])
      .where("market_id", marketId)
      .where(function () {
        this.where({ id: consentAuditId }).orWhereRaw(
          "payload->>'delivery_decision_id' = ?",
          [deliveryDecisionId]
        );
      })
      .orderBy("created_at", "asc");

    const payload = {
      story: "1.10",
      generated_at: new Date().toISOString(),
      reused_existing: reusedExisting,
      order_id: ORDER_ID,
      entitlement_id: ENTITLEMENT_ID,
      delivery: proof,
      audit_chain: auditRows.map((row) => ({
        id: row.id,
        market_id: row.market_id,
        created_at: row.created_at,
        payload:
          typeof row.payload === "string" ? JSON.parse(row.payload) : row.payload,
      })),
      emitted_events: events.events.map(safeEvent),
      notification_dispatch_mode: NOTIFICATION_DISPATCH_MODE,
      pii_redaction: "recipient_email and recipient_phone were not stored for this proof run",
    };

    mkdirSync(dirname(OUT_PATH), { recursive: true });
    writeFileSync(OUT_PATH, `${JSON.stringify(payload, null, 2)}\n`, "utf8");
    process.stdout.write(`${JSON.stringify(payload, null, 2)}\n`);
}

export default withMedusaExecMarketContext("story-1-10-voucher-delivery-proof", voucherDeliveryProof);
