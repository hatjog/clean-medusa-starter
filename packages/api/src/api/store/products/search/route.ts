import type { MedusaRequest, MedusaResponse } from "@medusajs/framework/http";
import {
  ContainerRegistrationKeys,
  QueryContext,
} from "@medusajs/framework/utils";
import type { Knex } from "knex";
import { marketContextStorage } from "../../../../lib/market-context";
import { searchProductIdsForSalesChannel } from "../../../../lib/product-market-scope";
import {
  MARKET_SCOPE_DENIED_COHORT,
  recordRequest,
} from "../../../../lib/request-log-aggregator";
import { augmentProductsWithVendorMeta } from "../../../../lib/multi-vendor-resolver";

type SearchBody = {
  query: string;
  page: number;
  hitsPerPage: number;
  currency_code?: string;
  region_id?: string;
  customer_id?: string;
  customer_group_id?: string[];
};

type QueryGraphResult = {
  data: Array<Record<string, unknown>>;
};

/**
 * v1.17.0 Story 2.6 (AD-57, DW-15-068, ADR-262) — kontrakt odmowy wyszukiwania.
 *
 * Wcześniej brak kanału w kontekście dawał PUSTĄ odpowiedź 200 — ciche pominięcie
 * scopingu nieodróżnialne od „brak wyników”. Teraz niepełny kontekst rynku jest
 * odmową 403 z tym samym kształtem i kohortą co `denyMarketScope()` listingu
 * (`api/middlewares.ts`, Story 2.3): `{ message, reason }`.
 */
export const SEARCH_MARKET_SCOPE_UNRESOLVABLE_MESSAGE = "Market scope unresolvable";

export type SearchMarketScopeDenialReason =
  | "context_missing"
  | "market_id_missing"
  | "sales_channel_id_missing";

export function searchMarketScopeDenialReason(
  context: { market_id?: string; sales_channel_id?: string } | undefined
): SearchMarketScopeDenialReason | null {
  if (!context?.market_id && !context?.sales_channel_id) {
    return "context_missing";
  }
  if (!context.market_id) {
    return "market_id_missing";
  }
  if (!context.sales_channel_id) {
    return "sales_channel_id_missing";
  }
  return null;
}

function denySearchMarketScope(
  req: MedusaRequest,
  res: MedusaResponse,
  reason: SearchMarketScopeDenialReason
): void {
  const context = marketContextStorage.getStore();
  const payload = {
    reason,
    gate: "request",
    path: req.originalUrl ?? req.url,
    method: req.method,
    market_id: context?.market_id ?? null,
    sales_channel_id: context?.sales_channel_id ?? null,
  };
  const message = "[gp] market-scope-denied (search)";
  let logger: { warn?: (...args: unknown[]) => void } | undefined;
  try {
    logger = req.scope?.resolve?.(ContainerRegistrationKeys.LOGGER) as typeof logger;
  } catch {
    logger = undefined;
  }
  if (typeof logger?.warn === "function") {
    logger.warn(message, payload);
  } else {
    console.warn(message, payload);
  }
  recordRequest({
    ts: Date.now(),
    duration_ms: 0,
    status_code: 403,
    cohort: MARKET_SCOPE_DENIED_COHORT,
  });
  res.status(403).json({
    message: SEARCH_MARKET_SCOPE_UNRESOLVABLE_MESSAGE,
    reason,
  });
}

function buildEmptyResponse(body: SearchBody, processingTimeMS = 0) {
  return {
    products: [],
    nbHits: 0,
    page: body.page,
    nbPages: 0,
    hitsPerPage: body.hitsPerPage,
    facets: {},
    facets_stats: {},
    processingTimeMS,
    query: body.query,
  };
}

export async function POST(req: MedusaRequest, res: MedusaResponse) {
  // Rynek żądania jest TYLKO ten z `marketContextStorage` (hak AD-52) — bez
  // ponownego wyliczania z klucza, kanału ani nagłówka (DW-15-097).
  const context = marketContextStorage.getStore();
  const denial = searchMarketScopeDenialReason(context);
  if (denial) {
    denySearchMarketScope(req, res, denial);
    return;
  }
  const salesChannelId = context!.sales_channel_id as string;
  const marketId = context!.market_id;
  const raw = ((req.validatedBody ?? req.body ?? {}) as Partial<SearchBody>);
  const page = typeof raw.page === "number" && !isNaN(raw.page) && raw.page >= 0 ? raw.page : 0;
  const hitsPerPage =
    typeof raw.hitsPerPage === "number" && !isNaN(raw.hitsPerPage) && raw.hitsPerPage > 0
      ? raw.hitsPerPage
      : 20;
  const body: SearchBody = {
    query: typeof raw.query === "string" ? raw.query : "",
    page,
    hitsPerPage,
    ...(raw.currency_code ? { currency_code: raw.currency_code } : {}),
    ...(raw.region_id ? { region_id: raw.region_id } : {}),
    ...(raw.customer_id ? { customer_id: raw.customer_id } : {}),
    ...(raw.customer_group_id ? { customer_group_id: raw.customer_group_id } : {}),
  };
  const startedAt = Date.now();

  const db = req.scope.resolve(ContainerRegistrationKeys.PG_CONNECTION) as Knex;
  const offset = page * hitsPerPage;
  const { productIds, count } = await searchProductIdsForSalesChannel(
    db,
    { salesChannelId, marketId },
    {
      query: body.query,
      offset,
      limit: hitsPerPage,
    }
  );

  if (!productIds.length) {
    res.json({
      ...buildEmptyResponse(body, Date.now() - startedAt),
      nbHits: count,
      nbPages: count > 0 ? Math.ceil(count / body.hitsPerPage) : 0,
    });
    return;
  }

  const query = req.scope.resolve(ContainerRegistrationKeys.QUERY) as {
    graph: (input: Record<string, unknown>) => Promise<QueryGraphResult>;
  };
  const hasPricingContext =
    body.currency_code ||
    body.region_id ||
    body.customer_id ||
    body.customer_group_id;
  const contextParams: Record<string, unknown> = {};

  if (hasPricingContext) {
    contextParams.variants = {
      calculated_price: QueryContext({
        ...(body.currency_code && { currency_code: body.currency_code }),
        ...(body.region_id && { region_id: body.region_id }),
        ...(body.customer_id && { customer_id: body.customer_id }),
        ...(body.customer_group_id && {
          customer_group_id: body.customer_group_id,
        }),
      }),
    };
  }

  const { data: products } = await query.graph({
    entity: "product",
    fields: [
      "*",
      "images.*",
      "options.*",
      "options.values.*",
      "variants.*",
      "variants.options.*",
      "variants.prices.*",
      ...(hasPricingContext ? ["variants.calculated_price.*"] : []),
      "categories.*",
      "collection.*",
      "type.*",
      "tags.*",
      "seller.*",
    ],
    filters: {
      id: productIds,
    },
    ...(Object.keys(contextParams).length > 0 && { context: contextParams }),
  });

  const productsById = new Map(products.map((product) => [product.id, product]));
  const orderedProducts = productIds
    .map((productId) => productsById.get(productId))
    .filter(Boolean);

  await augmentProductsWithVendorMeta(orderedProducts as Array<Record<string, unknown>>, db);

  res.json({
    products: orderedProducts,
    nbHits: count,
    page: body.page,
    nbPages: count > 0 ? Math.ceil(count / body.hitsPerPage) : 0,
    hitsPerPage: body.hitsPerPage,
    facets: {},
    facets_stats: {},
    processingTimeMS: Date.now() - startedAt,
    query: body.query,
  });
}
