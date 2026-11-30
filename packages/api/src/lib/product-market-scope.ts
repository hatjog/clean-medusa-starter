import type { Knex } from "knex";

type ProductRow = {
  id: string;
};

/**
 * Filters for the custom pipeline endpoint /store/products/filtered.
 * min_price / max_price are intentionally excluded — they go to query.graph() as Medusa native pricing params.
 */
export type FilterParams = {
  tag_id?: string[];
  tag_value?: string[];
  category_id?: string[];
  city?: string[];
  duration?: number[];
  min_rating?: number;
};

type SearchArgs = {
  query: string;
  offset: number;
  limit: number;
};

function buildScopedProductQuery(db: Knex, salesChannelId: string) {
  return db("product as product")
    .distinct("product.id", "product.updated_at")
    .innerJoin("product_sales_channel as psc", "product.id", "psc.product_id")
    .where("psc.sales_channel_id", salesChannelId)
    .where("product.status", "published")
    .whereNull("product.deleted_at")
    .whereNull("psc.deleted_at");
}

/**
 * Zbiór ID produktów listingu (v1.17.0 Story 2.6 runda 2 — findingi HIGH/MEDIUM).
 *
 * Gdy podany jest `marketId`, warstwa `gp.market_id` (AD-57) jest nakładana
 * W ZAPYTANIU — przed paginacją rdzenia — więc obcorynkowy produkt podpięty do
 * kanału rynku żądania nie wchodzi do zbioru ID, niezależnie od `fields` klienta,
 * a `count` rdzenia liczy wyłącznie własne produkty.
 */
export async function listProductIdsForSalesChannel(
  db: Knex,
  salesChannelId: string,
  marketId?: string
): Promise<string[]> {
  const scoped = buildScopedProductQuery(db, salesChannelId);
  const query = marketId ? applyProductMarketLayer(scoped, marketId) : scoped;
  const rows = await query
    .orderBy("product.updated_at", "desc")
    .orderBy("product.id", "asc");

  return (rows as ProductRow[]).map((row) => row.id);
}

export async function filterProductIdsForSalesChannel(
  db: Knex,
  salesChannelId: string,
  productIds: string[],
  pagination?: { offset: number; limit: number }
): Promise<{ ids: string[]; count: number }> {
  if (!productIds.length) {
    return { ids: [], count: 0 };
  }

  const baseQuery = buildScopedProductQuery(db, salesChannelId).whereIn(
    "product.id",
    productIds
  );

  const countResult = await db
    .from(baseQuery.clone().as("scoped_products"))
    .count<{ count: string }>({ count: "*" })
    .first();

  const count = Number(countResult?.count ?? 0);

  if (count === 0) {
    return { ids: [], count: 0 };
  }

  let pageQuery = baseQuery.clone();

  if (pagination) {
    pageQuery = pageQuery.offset(pagination.offset).limit(pagination.limit);
  }

  const rows = await pageQuery;

  return {
    ids: (rows as ProductRow[]).map((row) => row.id),
    count,
  };
}

/**
 * Filters product IDs by a set of custom filters using a dynamic Knex pipeline.
 * Called by GET /store/products/filtered when any non-native Medusa filter is active.
 *
 * NOTE: min_price / max_price are NOT filtered here — pass them to query.graph() instead.
 * NOTE: Suspended sellers are excluded via LEFT JOIN (products without a seller are kept).
 */
export async function filterProductIdsByFilters(
  db: Knex,
  salesChannelId: string,
  filters: FilterParams,
  pagination: { offset: number; limit: number }
): Promise<{ productIds: string[]; count: number }> {
  // Base scoped query: published, not deleted, within sales channel.
  // We extend DISTINCT columns to include created_at for ORDER BY.
  let query = buildScopedProductQuery(db, salesChannelId).column(
    "product.created_at"
  );

  // LEFT JOIN seller chain so we can:
  //  (a) filter out non-open sellers
  //  (b) optionally filter by seller rating (via review subquery)
  // Soft-deleted links / sellers are excluded via ON clause to preserve LEFT JOIN semantics.
  query = query
    .leftJoin("product_product_seller_seller as ppss", function () {
      this.on("product.id", "=", "ppss.product_id").andOnNull(
        "ppss.deleted_at"
      );
    })
    .leftJoin("seller", function () {
      this.on("ppss.seller_id", "=", "seller.id").andOnNull(
        "seller.deleted_at"
      );
    })
    .where((builder) => {
      builder
        .where("seller.status", "open")
        .orWhereNull("seller.id");
    });

  // tag filters: support both DB UUIDs and stable config values (for example style:soft-glow)
  if (filters.tag_id?.length || filters.tag_value?.length) {
    query = query.join("product_tags as pt", "product.id", "pt.product_id");

    if (filters.tag_value?.length) {
      query = query
        .join("product_tag as ptag", "pt.product_tag_id", "ptag.id")
        .whereNull("ptag.deleted_at");
    }

    query = query.where((builder) => {
      if (filters.tag_id?.length) {
        builder.whereIn("pt.product_tag_id", filters.tag_id);
      }

      if (filters.tag_value?.length) {
        builder.orWhereIn("ptag.value", filters.tag_value);
      }
    });
  }

  // category_id: INNER JOIN product_category_product
  if (filters.category_id?.length) {
    query = query
      .join(
        "product_category_product as pcp",
        "product.id",
        "pcp.product_id"
      )
      .whereIn("pcp.product_category_id", filters.category_id);
  }

  // city: Mercur 2 seller entity has no `city` column.
  // We scope location filtering through seller.metadata.gp.locations[].city,
  // which is the canonical write-path populated by gp-config vendor sync.
  if (filters.city?.length) {
    const normalizedCities = filters.city
      .map((city) => city.trim().toLocaleLowerCase("pl-PL"))
      .filter(Boolean);

    if (normalizedCities.length) {
      const placeholders = normalizedCities.map(() => "?").join(", ");
      query = query.whereRaw(
        `EXISTS (
          SELECT 1
          FROM jsonb_array_elements(COALESCE(seller.metadata->'gp'->'locations', '[]'::jsonb)) AS location
          WHERE lower(location->>'city') IN (${placeholders})
        )`,
        normalizedCities
      );
    }
  }

  // duration: INNER JOIN product_variant with regex guard before ::int cast (non-numeric metadata values are skipped)
  if (filters.duration?.length) {
    const placeholders = filters.duration.map(() => "?").join(", ");
    query = query
      .join("product_variant as pv", "product.id", "pv.product_id")
      .whereRaw(`pv.metadata->>'duration' ~ '^\\d+$'`)
      .whereRaw(
        `(pv.metadata->>'duration')::int IN (${placeholders})`,
        filters.duration
      );
  }

  // min_rating: correlated subquery computes AVG(rating) from review table
  // via junction table seller_seller_review_review.
  // Products without a seller (NULL seller.id) are naturally excluded.
  if (filters.min_rating !== undefined) {
    // prettier-ignore
    query = query.whereRaw(
      `COALESCE((
        SELECT AVG(r.rating)
        FROM review r
        JOIN seller_seller_review_review ssrr
          ON ssrr.review_id = r.id
          AND ssrr.deleted_at IS NULL
        WHERE ssrr.seller_id = seller.id
          AND r.deleted_at IS NULL
      ), 0) >= ?`,
      [filters.min_rating]
    );
  }

  // COUNT: wrap the DISTINCT subquery to get total matching products
  const countResult = await db
    .from(query.clone().as("scoped_products"))
    .count<{ count: string }>({ count: "*" })
    .first();

  const count = Number(countResult?.count ?? 0);

  if (count === 0) {
    return { productIds: [], count: 0 };
  }

  // Paginated IDs, ordered by created_at DESC for deterministic results
  const rows = await query
    .clone()
    .orderBy("product.created_at", "desc")
    .orderBy("product.id", "asc")
    .offset(pagination.offset)
    .limit(pagination.limit);

  return {
    productIds: (rows as ProductRow[]).map((row) => row.id),
    count,
  };
}

/**
 * Rynek żądania wyszukiwania (v1.17.0 Story 2.6, AD-57, DW-15-097).
 *
 * Oba pola pochodzą z `marketContextStorage` (hak AD-52) — wywołujący przekazuje
 * je wprost z kontekstu, nigdy nie wylicza rynku ponownie (z kanału, klucza
 * czy nagłówka).
 */
export type SearchMarketScope = {
  salesChannelId: string;
  marketId: string;
};

/**
 * Warstwa `gp.market_id` (AD-57): produkt, którego metadane wskazują INNY rynek
 * niż rynek żądania, wypada z wyniku nawet wtedy, gdy jest podpięty do kanału
 * sprzedaży rynku żądania. Kanał nie jest dowodem rynku — to jest warstwa,
 * która tę lukę zamyka.
 *
 * Semantyka odczytu rynku produktu jest lustrem `productMarketId()` z
 * `api/middlewares.ts` (brama wyjściowa listingu): obiekt `metadata.gp` →
 * `gp.market_id`; inaczej legacy `metadata.market_id`; pusty/biały napis =
 * brak rynku. Produkt bez rynku w metadanych zostaje (zakres kanału nadal
 * obowiązuje) — tak samo jak w listingu.
 */
export const PRODUCT_MARKET_ID_SQL = `NULLIF(BTRIM(CASE WHEN jsonb_typeof(product.metadata->'gp') = 'object' THEN product.metadata->'gp'->>'market_id' ELSE product.metadata->>'market_id' END), '')`;

export function applyProductMarketLayer<T extends Knex.QueryBuilder>(
  query: T,
  marketId: string
): T {
  return query.whereRaw(
    `(${PRODUCT_MARKET_ID_SQL} IS NULL OR ${PRODUCT_MARKET_ID_SQL} = ?)`,
    [marketId]
  ) as T;
}

export class SearchMarketScopeMissingError extends Error {
  constructor(readonly missing: "sales_channel_id" | "market_id") {
    super(`search market scope incomplete: ${missing} missing`);
    this.name = "SearchMarketScopeMissingError";
  }
}

export async function searchProductIdsForSalesChannel(
  db: Knex,
  scope: SearchMarketScope,
  args: SearchArgs
): Promise<{ productIds: string[]; count: number }> {
  // Fail-closed: niepełny zakres to błąd, nigdy zapytanie bez warstwy rynku.
  if (!scope?.salesChannelId) {
    throw new SearchMarketScopeMissingError("sales_channel_id");
  }
  if (!scope.marketId) {
    throw new SearchMarketScopeMissingError("market_id");
  }
  const baseQuery = applyProductMarketLayer(
    buildScopedProductQuery(db, scope.salesChannelId),
    scope.marketId
  );
  const trimmedQuery = args.query.trim();

  if (trimmedQuery) {
    const pattern = `%${trimmedQuery}%`;

    baseQuery.andWhere((builder) => {
      builder
        .whereILike("product.title", pattern)
        .orWhereILike("product.handle", pattern)
        .orWhereILike("product.subtitle", pattern)
        .orWhereILike("product.description", pattern);
    });
  }

  const countResult = await db
    .from(baseQuery.clone().as("scoped_products"))
    .count<{ count: string }>({ count: "*" })
    .first();

  const rows = await baseQuery
    .clone()
    .orderBy("product.updated_at", "desc")
    .orderBy("product.id", "asc")
    .offset(args.offset)
    .limit(args.limit);

  return {
    productIds: (rows as ProductRow[]).map((row) => row.id),
    count: Number(countResult?.count ?? 0),
  };
}
