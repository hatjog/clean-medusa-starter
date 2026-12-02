/**
 * vendor-auth-matcher — the SINGLE source of truth about what authenticates
 * a `/vendor/*` route (v1.15.0 Story 5.4, FR-11 closure, AD-20, NFR-1, ADR-194).
 *
 * == Why this module exists ==
 * Before 5.4 the answer to "what authenticates this vendor route?" had two
 * carriers that agreed by accident: a per-route HOF (`withVendorAuth`) and a
 * pinned inventory inside `_grow/tools/assert_auth_transport.py`. Neither was
 * derived from the middleware chain, so a NEW `/vendor/*` route was
 * unauthenticated by default and both carriers stayed green about it.
 *
 * Now there is one carrier: the matcher below. Everything else — the gate in
 * `api/middlewares.ts`, the static validator, the negative control test — reads
 * THIS module. A route is authenticated unless it appears in
 * `VENDOR_HMAC_EXEMPT_ROUTES`, and every exemption has to say what
 * authenticates it INSTEAD. "Nothing" is not an available answer.
 *
 * == Why exemptions live in code and not in matcher ordering ==
 * Medusa applies EVERY matching middleware entry, so "put the bearer routes
 * first" would not exempt anything — it would run both. The exemption therefore
 * has to be a decision the gate makes per request, from a named list, which is
 * also the only shape a static validator can read back.
 */
import type {
  MedusaNextFunction,
  MedusaRequest,
  MedusaResponse,
} from "@medusajs/framework/http"

import { vendorAuthMiddleware } from "./vendor-auth"

/** The one matcher that puts `/vendor/*` behind vendor authentication. */
export const VENDOR_HMAC_MATCHER = "/vendor/*"

export type VendorHmacExemption = {
  /** Express-style matcher, `:param` segments allowed. */
  matcher: string
  /** What authenticates the route INSTEAD of the S2S signature. */
  transport: "browser-bearer" | "mercur-seller-context"
  /** Why this surface cannot carry an S2S signature. */
  reason: string
}

/**
 * Routes that are deliberately NOT behind the HMAC gate.
 *
 * These are browser-initiated surfaces: the vendor panel holds a seller JWT, it
 * does not hold (and must never hold) a server-to-server signing secret. Each
 * entry still names a transport, so an exemption can never mean "unauthenticated".
 */
/**
 * Trasy `/vendor/*` NALEZACE DO GP — jedyne, ktore ta bramka ma prawo strzec.
 *
 * == Dlaczego ta lista w ogole powstala (v1.15.0, DW-15-171) ==
 * Do tej zmiany bramka stala przed KAZDYM `/vendor/*`, czyli takze przed calym
 * upstreamowym API Mercura. Zmierzone 2026-08-11: GP ma tu SZESC wlasnych tras,
 * z czego piec bylo juz zwolnionych — bramka strzegla wiec realnie JEDNEJ trasy
 * (`/vendor/training-cert/upload`), a przy okazji odrzucala 21 roznych tras
 * potrzebnych panelowi do wyrenderowania jednego ekranu. Upstream ma WLASNE
 * uwierzytelnienie (`authenticate("member", [session, bearer])` + `ensureSellerMiddleware`
 * weryfikujacy czlonkostwo w `seller_member`), wiec podpis S2S nic tam nie dodawal
 * poza wylaczeniem panelu.
 *
 * == Co ZOSTAJE z niezmiennika ADR-194 ==
 * „Nowa trasa GP nie jest cicho otwarta" obowiazuje dalej i jest MOCNIEJSZE niz
 * przedtem: ta lista jest LUSTREM systemu plikow (`api/vendor/**\/route.ts`), a
 * `assert_auth_transport.py` czerwieni sie w OBIE strony — trasa GP spoza listy
 * jest bledem, wpis bez pliku jest bledem. Wczesniej domyslnosc brala sie
 * z prefiksu sciezki, wiec obejmowala tez cudze trasy i nikt tego nie mierzyl.
 */
export const VENDOR_GP_OWNED_ROUTES: readonly string[] = [
  "/vendor/auth/sessions",
  "/vendor/competitive-insights",
  // v1.17.0 Story 10.3 (DW-15-172, PO D-24/D-25): siedem tras panelu po
  // stronie GP — wszystkie zwolnione niżej jako `mercur-seller-context`.
  "/vendor/customers",
  "/vendor/customers/:id",
  "/vendor/customer-groups",
  "/vendor/customer-groups/:id",
  "/vendor/customer-groups/:id/customers",
  "/vendor/magic-links/:jti/revoke",
  "/vendor/me",
  "/vendor/members",
  "/vendor/notifications",
  "/vendor/product-collections",
  "/vendor/sellers/me/onboarding",
  "/vendor/sellers/me/reviews",
  "/vendor/training-cert/upload",
  "/vendor/vouchers/:code/lookup",
  "/vendor/vouchers/:code/redeem",
  "/vendor/vouchers/:code/reverse-redemption",
]

export const VENDOR_HMAC_EXEMPT_ROUTES: readonly VendorHmacExemption[] = [
  {
    matcher: "/vendor/auth/sessions",
    transport: "browser-bearer",
    reason:
      "vendor-panel session list — browser holds a seller JWT; wired to " +
      'authenticate("seller", ["bearer"]) in middlewares.ts',
  },
  {
    matcher: "/vendor/magic-links/:jti/revoke",
    transport: "browser-bearer",
    reason:
      "vendor-panel magic-link revoke — browser-initiated, same seller JWT as the session list",
  },
  {
    matcher: "/vendor/competitive-insights",
    transport: "mercur-seller-context",
    reason:
      "Mercur `ensureSeller` populates req.seller_context; identity comes from the " +
      "upstream seller session, not from a GP signature",
  },
  // v1.15.0 Story 5.8 (AC2, FR-10a, UX-DR8/UX-DR9): ekran realizacji vouchera
  // w panelu salonu. Do tej story obie trasy szły przez bramkę HMAC, a panel
  // wołał je `fetchQuery`-em niosącym sesję sprzedawcy Mercura — czyli
  // KAŻDE żądanie z panelu kończyło się `401`. Alternatywą było wstrzyknięcie
  // materiału podpisującego S2S do przeglądarki; jest ona ODRZUCONA (sekret
  // S2S w kliencie to sekret opublikowany), a zapowiedź „a future iteration
  // will inject the HMAC signer inside fetchQuery" z nagłówka
  // `voucher-redeem.tsx` przestaje obowiązywać.
  {
    matcher: "/vendor/vouchers/:code/lookup",
    transport: "mercur-seller-context",
    reason:
      "vendor-panel voucher lookup — browser-initiated; Mercur `ensureSellerMiddleware` " +
      "(mounted by upstream on /vendor/*) populates req.seller_context.seller_id and " +
      "rejects unauthenticated requests before the handler. The browser must never hold " +
      "the S2S signing key, so the signature transport is unavailable here by design.",
  },
  {
    matcher: "/vendor/vouchers/:code/redeem",
    transport: "mercur-seller-context",
    reason:
      "vendor-panel voucher redeem — same browser transport as the lookup above; the " +
      "redeem route resolves the tenant from req.seller_context and hands it to " +
      "VoucherService.redeemForSeller (AD-20: one tenant-taking domain operation).",
  },
  // v1.16.0 Story 5.7 (AC2, D-36): korekta pomyłkowej realizacji z panelu.
  {
    matcher: "/vendor/vouchers/:code/reverse-redemption",
    transport: "mercur-seller-context",
    reason:
      "vendor-panel redemption correction — same browser transport as lookup/redeem; " +
      "the tenant comes from req.seller_context and is enforced in the voucher-code " +
      "state producer (seller_id predicate) inside the correction transaction.",
  },
  // v1.17.0 Story 10.3 (DW-15-172, review R-1): trasy panelu po stronie GP.
  // Podpis S2S jest tu niedostępny z założenia (przeglądarka), więc samo
  // dopisanie do VENDOR_GP_OWNED_ROUTES dałoby panelowi 401 na każdym żądaniu.
  {
    matcher: "/vendor/me",
    transport: "mercur-seller-context",
    reason:
      "vendor-panel authenticated member (Story 10.3) — browser-initiated; Mercur `ensureSellerMiddleware` " +
      "populates req.seller_context after the seller_member check and the route passes it " +
      "explicitly to withVendorPanelMarket (market carrier + seller market must match).",
  },
  {
    matcher: "/vendor/members",
    transport: "mercur-seller-context",
    reason:
      "vendor-panel seller member list (Story 10.3) — browser-initiated; Mercur `ensureSellerMiddleware` " +
      "populates req.seller_context after the seller_member check and the route passes it " +
      "explicitly to withVendorPanelMarket (market carrier + seller market must match).",
  },
  {
    matcher: "/vendor/notifications",
    transport: "mercur-seller-context",
    reason:
      "vendor-panel seller notifications (Story 10.3) — browser-initiated; Mercur `ensureSellerMiddleware` " +
      "populates req.seller_context after the seller_member check and the route passes it " +
      "explicitly to withVendorPanelMarket (market carrier + seller market must match).",
  },
  {
    matcher: "/vendor/customers",
    transport: "mercur-seller-context",
    reason: "Story 10.3 r4: GP overrides core customer reads; Mercur membership sets req.seller_context passed to withVendorPanelMarket; groups require the seller-market GP link.",
  },
  {
    matcher: "/vendor/customers/:id",
    transport: "mercur-seller-context",
    reason: "Story 10.3 r4: GP overrides core customer reads; Mercur membership sets req.seller_context passed to withVendorPanelMarket; groups require the seller-market GP link.",
  },
  {
    matcher: "/vendor/customer-groups",
    transport: "mercur-seller-context",
    reason:
      "vendor-panel seller customer groups (list + create) (Story 10.3) — browser-initiated; Mercur `ensureSellerMiddleware` " +
      "populates req.seller_context after the seller_member check and the route passes it " +
      "explicitly to withVendorPanelMarket (market carrier + seller market must match).",
  },
  {
    matcher: "/vendor/customer-groups/:id",
    transport: "mercur-seller-context",
    reason: "Story 10.3 PO 57(a): Mercur seller_member check sets req.seller_context; withVendorPanelMarket verifies market and the GP link authorizes detail/update/delete.",
  },
  {
    matcher: "/vendor/customer-groups/:id/customers",
    transport: "mercur-seller-context",
    reason: "Story 10.3 PO 57(a): Mercur seller_member check sets req.seller_context; withVendorPanelMarket verifies market, GP link owns group and seller_customer scopes customer ids.",
  },
  {
    matcher: "/vendor/product-collections",
    transport: "mercur-seller-context",
    reason:
      "vendor-panel collections list (Story 10.3) — browser-initiated; Mercur `ensureSellerMiddleware` " +
      "populates req.seller_context after the seller_member check and the route passes it " +
      "explicitly to withVendorPanelMarket (market carrier + seller market must match).",
  },
  {
    matcher: "/vendor/sellers/me/onboarding",
    transport: "mercur-seller-context",
    reason:
      "vendor-panel seller onboarding progress (Story 10.3) — browser-initiated; Mercur `ensureSellerMiddleware` " +
      "populates req.seller_context after the seller_member check and the route passes it " +
      "explicitly to withVendorPanelMarket (market carrier + seller market must match).",
  },
  {
    matcher: "/vendor/sellers/me/reviews",
    transport: "mercur-seller-context",
    reason:
      "vendor-panel seller reviews (Story 10.3) — browser-initiated; Mercur `ensureSellerMiddleware` " +
      "populates req.seller_context after the seller_member check and the route passes it " +
      "explicitly to withVendorPanelMarket (market carrier + seller market must match).",
  },
]

function exemptionToRegExp(matcher: string): RegExp {
  const pattern = matcher
    .split("/")
    .map((segment) =>
      segment.startsWith(":") ? "[^/]+" : segment.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")
    )
    .join("/")
  return new RegExp(`^${pattern}/?$`)
}

const EXEMPT_PATTERNS: readonly RegExp[] = VENDOR_HMAC_EXEMPT_ROUTES.map((entry) =>
  exemptionToRegExp(entry.matcher)
)

/**
 * The request path as the ROUTER sees it, not as this middleware's mount point
 * sees it. `req.path` is relative to the mount when Express strips a prefix, so
 * using it here would silently mis-classify exemptions; `originalUrl` is the
 * only field guaranteed to carry the full path.
 */
export function vendorRequestPath(req: Pick<MedusaRequest, "originalUrl"> & { url?: string }): string {
  const raw = req.originalUrl ?? req.url ?? ""
  const withoutQuery = raw.split("?")[0]
  return withoutQuery.length > 1 ? withoutQuery.replace(/\/+$/, "") : withoutQuery
}

const GP_OWNED_PATTERNS: readonly RegExp[] = VENDOR_GP_OWNED_ROUTES.map((matcher) =>
  exemptionToRegExp(matcher)
)

/** True when the path is a route THIS repo owns (and therefore may gate). */
export function isVendorGpOwnedRoute(path: string): boolean {
  return GP_OWNED_PATTERNS.some((pattern) => pattern.test(path))
}

/** True when the path is on the named exemption list (browser transports). */
export function isVendorHmacExempt(path: string): boolean {
  return EXEMPT_PATTERNS.some((pattern) => pattern.test(path))
}

/**
 * vendorHmacGateMiddleware — mounted once, on `VENDOR_HMAC_MATCHER`.
 *
 * Non-exempt `/vendor/**` request without a valid signature never reaches its
 * handler. That is the property AC4 measures with a route fixture that exists
 * in no inventory at all: default-authenticated, not default-open.
 */
export async function vendorHmacGateMiddleware(
  req: MedusaRequest,
  res: MedusaResponse,
  next: MedusaNextFunction
): Promise<void> {
  const path = vendorRequestPath(req)

  // Trasa spoza wlasnosci GP nie jest tu bramkowana — uwierzytelnia ja upstream.
  // Bramkowanie cudzej powierzchni nie dodawalo ochrony, tylko wylaczalo panel
  // (DW-15-171). Trasa GP z nazwanym transportem przegladarkowym idzie dalej
  // z tego samego powodu co przedtem.
  if (!isVendorGpOwnedRoute(path) || isVendorHmacExempt(path)) {
    next()
    return
  }

  await vendorAuthMiddleware(req, res, next)
}
