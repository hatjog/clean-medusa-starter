/**
 * Wave G7 (F-CC1-001): GP per-market Stripe payment provider wrapper.
 *
 * Wraps `@medusajs/payment-stripe`'s services with a constructor that
 * routes the secret resolution through `SecretsAdapter` +
 * `createMarketStripeResolver` — i.e. the per-market resolver from
 * v1.8.0 Story 1.1 that previously had 360 lines of unit tests but ZERO
 * production consumers (`_bmad-output/releases/v1.9.0/planning-artifacts/findings/cc-1-stripe-coherence-findings.md`
 * §F-CC1-001).
 *
 * Wiring shape (v1.9.x BonBeauty-only):
 *
 *   medusa-config.ts modules[payment].providers[0].resolve
 *       -> "./packages/api/src/modules/payment-stripe-multi-market"
 *      `id: "stripe"` so the runtime provider key remains `pp_stripe`
 *      (canonical id per `validate_stripe_provider_ssots.py`).
 *
 * v1.10.0+ extension (out of scope for v1.9.1): the constructor here
 * resolves the BonBeauty-only secret at boot; v1.10.0+ multi-market
 * activation will override `initiatePayment` / `authorizePayment` /
 * `capturePayment` to re-resolve per-request via `cart.metadata.market_id`,
 * keeping a small `Map<marketId, Stripe>` cache (per Story 1.2 GCP cache
 * pattern). ADR-100 amendment 2026-05-24 carry-out: ra-CC1-001.
 *
 * Lazy initialisation: Awilix `asFunction` is synchronous, but
 * `SecretsAdapter.getStripeKey` is async (interface contract — needed for
 * the GCP adapter network call). To stay sync at constructor time, the
 * wrapper kicks off resolution eagerly and exposes an awaiter that every
 * upstream method already invokes via `executeWithRetry` /
 * `paymentIntents.X` (since all upstream Stripe calls are async). The
 * `this.stripe_` proxy resolves the underlying SDK on first use.
 */

import { Modules, ModuleProvider } from "@medusajs/framework/utils"
import {
  StripeProviderService,
  StripeBlikService,
  StripePrzelewy24Service,
} from "@medusajs/payment-stripe/dist/services"
import {
  resolveSecretsAdapter,
  resolveMarketStripeCredentials,
  DEFAULT_MARKET_ID,
  type MaybeSecretsCradle,
} from "./resolve-stripe-options"
import {
  gpMinorToStripe,
} from "./amount-normalization"
import type { StripeMultiMarketOptions } from "./types"
import type { MarketId } from "../../lib/secrets/index"

/**
 * Symbol-keyed cache on the constructed instance so we never re-resolve
 * for the same provider service singleton lifetime.
 *
 * Stripe SDK class is reused across all services — we keep the resolved
 * `{ apiKey, webhookSecret }` Promise per (marketId) and let the upstream
 * `StripeBase` constructor receive a Stripe instance whose API key was
 * stamped via the resolver.
 */
const RESOLVED_OPTIONS = Symbol.for("gp.payment-stripe-multi-market.resolved-options")

type ResolvedOptions = {
  apiKey: string
  webhookSecret: string
}

type WithResolved<T> = T & {
  [RESOLVED_OPTIONS]?: Promise<ResolvedOptions>
}

/**
 * Resolves Stripe credentials via the per-market resolver and patches the
 * upstream provider's `options_` + `stripe_` fields in place. Idempotent —
 * subsequent calls reuse the cached Promise.
 *
 * Why patch in place: `StripeBase` reads `this.options_.webhookSecret` for
 * `constructWebhookEvent` and `this.stripe_` for every Stripe SDK call. The
 * upstream constructor already assigned both from the (placeholder)
 * options the wrapper handed it, so patching after first resolution gives
 * every upstream code path a real Stripe instance + real webhook secret
 * without subclassing every method.
 */
async function ensureResolved(
  service: WithResolved<StripeProviderService> & {
    options_: { apiKey: string; webhookSecret: string; [k: string]: unknown }
    stripe_: unknown
  },
  cradle: MaybeSecretsCradle,
  marketId: MarketId
): Promise<ResolvedOptions> {
  if (!service[RESOLVED_OPTIONS]) {
    service[RESOLVED_OPTIONS] = (async () => {
      const adapter = resolveSecretsAdapter(cradle)
      const resolved = await resolveMarketStripeCredentials(adapter, marketId)
      // Patch the upstream service's internal options so any downstream
      // upstream code reading `options_.webhookSecret` / `options_.apiKey`
      // sees the resolved values (e.g. `constructWebhookEvent`).
      service.options_.apiKey = resolved.apiKey
      service.options_.webhookSecret = resolved.webhookSecret
      // Replace the placeholder Stripe SDK instance with one that uses the
      // real key. We require Stripe lazily to avoid touching the upstream
      // dist if unavailable in some weird CI mode (matches upstream import
      // shape: `new Stripe(apiKey)`).
      // eslint-disable-next-line @typescript-eslint/no-var-requires
      const StripeCtor = require("stripe").default || require("stripe")
      service.stripe_ = new StripeCtor(resolved.apiKey)
      return resolved
    })()
  }
  return service[RESOLVED_OPTIONS]
}

/**
 * Placeholder apiKey + webhookSecret handed to the upstream constructor.
 * The upstream `validateOptions` requires `apiKey` to be defined; we
 * satisfy that with a sentinel that is immediately overwritten on the
 * first method call via `ensureResolved`. The sentinel is intentionally
 * non-empty so `isDefined` passes, but obviously invalid so any code path
 * that bypasses `ensureResolved` will fail loudly against Stripe rather
 * than silently using a wrong key.
 *
 * Format mirrors a typical Stripe test key so static analysis / log
 * scanners don't false-positive on it.
 */
const SENTINEL_KEY = "sk_test_GP_RESOLVER_PENDING_DO_NOT_USE"
const SENTINEL_WEBHOOK_SECRET = "whsec_GP_RESOLVER_PENDING_DO_NOT_USE"

function buildUpstreamOptions(
  options: StripeMultiMarketOptions
): { apiKey: string; webhookSecret: string; capture?: boolean } & Record<
  string,
  unknown
> {
  const { marketId: _omit, __allowLegacyExplicitKeys, ...passthrough } = options
  if (__allowLegacyExplicitKeys && options.apiKey && options.webhookSecret) {
    // Test-fixture path: hand the explicit values straight through.
    return {
      ...passthrough,
      apiKey: options.apiKey,
      webhookSecret: options.webhookSecret,
    }
  }
  return {
    ...passthrough,
    apiKey: SENTINEL_KEY,
    webhookSecret: SENTINEL_WEBHOOK_SECRET,
  }
}

function validateStripeMultiMarketOptions(
  options: unknown = {}
): void {
  StripeProviderService.validateOptions(
    buildUpstreamOptions((options ?? {}) as StripeMultiMarketOptions)
  )
}

/**
 * Mixin that overrides every async method on the upstream class to first
 * `await ensureResolved(...)` before delegating. Implemented as a manual
 * delegation table because the upstream class hierarchy uses
 * `AbstractPaymentProvider` from `@medusajs/framework/utils` which mucks
 * with prototype chains.
 */
/**
 * Stripe rejects `paymentIntents.cancel` for intents in a terminal state, so
 * the provider's `deletePayment` (→ `cancelPayment`) cannot remove such a
 * session. `canceled` is already tolerated by the upstream provider; `succeeded`
 * is the paid-but-orphaned case that otherwise wedges carts on every refresh.
 * Centralised + exported for direct unit coverage of the predicate.
 */
export function isUncancelablePaymentIntentStatus(
  status: string | null | undefined
): boolean {
  return status === "succeeded" || status === "canceled"
}

function withResolverGate<TBase extends new (...args: any[]) => any>(
  Base: TBase,
  defaultMarketId: MarketId
) {
  // TypeScript mixin classes require `constructor(...args: any[])` —
  // we interpret args[0] as the Awilix cradle and args[1] as our
  // StripeMultiMarketOptions, then pass the transformed upstream options
  // to the base class.
  abstract class StripeMultiMarketMixin extends Base {
    private __cradle: MaybeSecretsCradle
    private __marketId: MarketId
    private __wrapperOptions: StripeMultiMarketOptions

    constructor(...args: any[]) {
      const cradle = (args[0] ?? {}) as MaybeSecretsCradle
      const options = (args[1] ?? {}) as StripeMultiMarketOptions
      super(cradle, buildUpstreamOptions(options))
      this.__cradle = cradle
      this.__wrapperOptions = options
      this.__marketId = (options?.marketId ?? defaultMarketId) as MarketId
      // If legacy explicit-keys mode is on, mark resolved immediately so
      // ensureResolved() short-circuits (test fixture path).
      if (
        options?.__allowLegacyExplicitKeys &&
        options?.apiKey &&
        options?.webhookSecret
      ) {
        ;(this as WithResolved<this>)[RESOLVED_OPTIONS] = Promise.resolve({
          apiKey: options.apiKey,
          webhookSecret: options.webhookSecret,
        })
      }
    }

    protected async __ensureResolved(): Promise<ResolvedOptions> {
      return ensureResolved(this as any, this.__cradle, this.__marketId)
    }

    // Re-route every async method via the gate. We delegate by calling the
    // base prototype method explicitly so subclass overrides remain
    // honoured.
    //
    // Lokalne metody używają dokładnej granicy GP. Reszta semantyki i normalizacja
    // parametrów/statusów pozostaje w zainstalowanej klasie bazowej StripeBase.
    async initiatePayment({ currency_code, amount, data, context }: any): Promise<any> {
      const stripeAmount = gpMinorToStripe(amount, currency_code)
      await this.__ensureResolved()
      const intentRequest = {
        currency: currency_code,
        metadata: { ...(data?.metadata ?? {}), session_id: data?.session_id },
        ...(this as any).normalizePaymentIntentParameters(data),
        amount: stripeAmount,
        customer: context?.account_holder?.data?.id,
      }
      const sessionData = await (this as any).executeWithRetry(() =>
        (this as any).stripe_.paymentIntents.create(intentRequest, { idempotencyKey: context?.idempotency_key }))
      return { id: "id" in sessionData ? sessionData.id : data?.session_id, ...(this as any).getStatus(sessionData) }
    }
    async authorizePayment(...args: any[]): Promise<any> {
      await this.__ensureResolved()
      return super.authorizePayment(...args)
    }
    async capturePayment(...args: any[]): Promise<any> {
      await this.__ensureResolved()
      return super.capturePayment(...args)
    }
    async cancelPayment(...args: any[]): Promise<any> {
      await this.__ensureResolved()
      return super.cancelPayment(...args)
    }
    async deletePayment(...args: any[]): Promise<any> {
      await this.__ensureResolved()
      try {
        return await super.deletePayment(...args)
      } catch (error) {
        // Upstream `cancelPayment` (which `deletePayment` delegates to) only
        // tolerates an already-`canceled` PaymentIntent; a `succeeded` (paid)
        // intent cannot be canceled by Stripe and otherwise hard-fails the
        // entire cart mutation. Because Medusa abandons payment sessions during
        // ROUTINE cart refreshes (delete-line-item → refresh-payment-collection
        // → delete-payment-sessions → validate-deleted-payment-sessions), that
        // hard failure WEDGES the cart forever: a cart whose intent succeeded
        // but never completed (orphaned charge) can no longer have items
        // removed, edited, or re-checked-out — every mutation re-runs the same
        // doomed cancel and 500s. The intent is already paid (refunds run via
        // `refundPayment`, never here), so a terminal intent means the session
        // is effectively already gone → treat the delete as an idempotent
        // no-op success instead of propagating. `buildError()` flattens the
        // Stripe error (drops `payment_intent`), so re-derive the authoritative
        // status via a fresh retrieve rather than parsing the message.
        if (await this.__paymentIntentIsTerminal(args[0])) {
          return { data: (args[0] as { data?: unknown } | undefined)?.data ?? {} }
        }
        throw error
      }
    }

    /**
     * True when the session's Stripe PaymentIntent is in a terminal state that
     * Stripe refuses to cancel (`succeeded`/`canceled`). Used by
     * `deletePayment` to make session-abandonment idempotent. Any retrieve
     * failure (network / missing id) returns false so the original delete error
     * still propagates (fail-closed: never silently swallow a real failure).
     */
    private async __paymentIntentIsTerminal(input: any): Promise<boolean> {
      if (!input?.data?.id) return false
      try {
        const retrieved = await super.retrievePayment(input)
        const status = (retrieved?.data as { status?: string } | undefined)?.status
        return isUncancelablePaymentIntentStatus(status)
      } catch {
        return false
      }
    }
    async refundPayment({ amount, data, context }: any): Promise<any> {
      const stripeAmount = gpMinorToStripe(amount, data?.currency)
      await this.__ensureResolved()
      if (!data?.id) throw (this as any).buildError("No payment intent ID provided while refunding payment", new Error("No payment intent ID provided"))
      try {
        await (this as any).stripe_.refunds.create({ amount: stripeAmount, payment_intent: data.id }, { idempotencyKey: context?.idempotency_key })
      } catch (error) {
        if ((error as { code?: string }).code !== "charge_already_refunded") {
          throw (this as any).buildError("An error occurred in refundPayment", error)
        }
      }
      return { data }
    }
    async retrievePayment({ data }: any): Promise<any> {
      await this.__ensureResolved()
      try {
        const intent = await (this as any).stripe_.paymentIntents.retrieve(data?.id)
        return { data: { ...intent, amount: gpMinorToStripe(intent.amount, intent.currency) } }
      } catch (error) {
        throw (this as any).buildError("An error occurred in retrievePayment", error)
      }
    }
    async updatePayment({ data, currency_code, amount, context }: any): Promise<any> {
      const stripeAmount = amount == null ? undefined : gpMinorToStripe(amount, currency_code)
      await this.__ensureResolved()
      if (stripeAmount !== undefined && data?.amount === stripeAmount) return (this as any).getStatus(data)
      try {
        const intent = await (this as any).stripe_.paymentIntents.update(data?.id,
          { amount: stripeAmount }, { idempotencyKey: context?.idempotency_key })
        return (this as any).getStatus(intent)
      } catch (error) {
        throw (this as any).buildError("An error occurred in updatePayment", error)
      }
    }
    async getPaymentStatus(...args: any[]): Promise<any> {
      await this.__ensureResolved()
      return super.getPaymentStatus(...args)
    }
    async createAccountHolder(...args: any[]): Promise<any> {
      await this.__ensureResolved()
      return super.createAccountHolder(...args)
    }
    async updateAccountHolder(...args: any[]): Promise<any> {
      await this.__ensureResolved()
      return super.updateAccountHolder(...args)
    }
    async deleteAccountHolder(...args: any[]): Promise<any> {
      await this.__ensureResolved()
      return super.deleteAccountHolder(...args)
    }
    async listPaymentMethods(...args: any[]): Promise<any> {
      await this.__ensureResolved()
      return super.listPaymentMethods(...args)
    }
    async savePaymentMethod(...args: any[]): Promise<any> {
      await this.__ensureResolved()
      return super.savePaymentMethod(...args)
    }
    async getWebhookActionAndData(...args: any[]): Promise<any> {
      await this.__ensureResolved()
      const result = await super.getWebhookActionAndData(...args)
      // Upstream rozpoznał i zweryfikował zdarzenie, ale przeliczył kwotę na
      // major. Źródłem GP jest oryginalna całkowita kwota podpisanego obiektu.
      if (result?.data && result.data.amount != null) {
        const event = (this as any).constructWebhookEvent(args[0])
        const intent = event.data.object
        const amount = event.type === "payment_intent.succeeded" ? intent.amount_received
          : event.type === "payment_intent.amount_capturable_updated" ? intent.amount_capturable
          : event.type === "payment_intent.partially_funded"
            ? intent.next_action?.display_bank_transfer_instructions?.amount_remaining ?? intent.amount
            : intent.amount
        result.data.amount = gpMinorToStripe(amount, intent.currency)
      }
      return result
    }
  }
  return StripeMultiMarketMixin
}

/**
 * Identifier per `StripeProviderService.identifier = "stripe"`. Pinned
 * here so `validate_stripe_provider_ssots.py`'s canonical `pp_stripe`
 * derivation (`pp_<identifier>` via `medusa-config.ts id: "stripe"`)
 * continues to work without changes.
 */
const STRIPE_PROVIDER_IDENTIFIER = StripeProviderService.identifier as string
const BLIK_PROVIDER_IDENTIFIER = StripeBlikService.identifier as string
const P24_PROVIDER_IDENTIFIER = StripePrzelewy24Service.identifier as string

class GpStripeProviderService extends withResolverGate(
  StripeProviderService,
  DEFAULT_MARKET_ID
) {
  static identifier = STRIPE_PROVIDER_IDENTIFIER
  static validateOptions(options?: unknown): void {
    validateStripeMultiMarketOptions(options)
  }
}
class GpStripeBlikService extends withResolverGate(
  StripeBlikService,
  DEFAULT_MARKET_ID
) {
  static identifier = BLIK_PROVIDER_IDENTIFIER
  static validateOptions(options?: unknown): void {
    validateStripeMultiMarketOptions(options)
  }
}
class GpStripePrzelewy24Service extends withResolverGate(
  StripePrzelewy24Service,
  DEFAULT_MARKET_ID
) {
  static identifier = P24_PROVIDER_IDENTIFIER
  static validateOptions(options?: unknown): void {
    validateStripeMultiMarketOptions(options)
  }
}

export {
  GpStripeProviderService,
  GpStripeBlikService,
  GpStripePrzelewy24Service,
  buildUpstreamOptions,
  ensureResolved,
  withResolverGate,
  SENTINEL_KEY,
  SENTINEL_WEBHOOK_SECRET,
}

// Medusa ModuleProvider entry — registered in `medusa-config.ts` modules[].
export default ModuleProvider(Modules.PAYMENT, {
  services: [
    GpStripeProviderService,
    GpStripeBlikService,
    GpStripePrzelewy24Service,
  ],
})
