import knex, { Knex } from "knex";
import {
  filterProductIdsForSalesChannel,
  listProductIdsForSalesChannel,
  searchProductIdsForSalesChannel,
} from "../../lib/product-market-scope";

/**
 * v1.17.0 Story 2.6 (AC2 DW-15-097, AC4 ADR-262, KU-57.2) — warstwa
 * `gp.market_id` wyszukiwania na REALNYM PostgreSQL (baza *_test stacka gp-test).
 *
 * Fikstury powstają w transakcji i są wycofywane (ROLLBACK) — suita nie zostawia
 * śladu w bazie. Przypadek kluczowy: produkt rynku testmarketb PODPIĘTY do kanału
 * bonbeauty. Sam zakres kanału go przepuszcza; warstwa rynku musi go odrzucić.
 *
 * Profil: `pnpm run test:integration:story-2-6-search-market-scope-pg`.
 */
const DATABASE_URL = process.env.DATABASE_URL ?? "";

let db: Knex;

function databaseName(url: string): string {
  try {
    return decodeURIComponent(new URL(url).pathname.replace(/^\//, ""));
  } catch {
    return "";
  }
}

async function channelFor(trx: Knex, marketId: string): Promise<string> {
  // Baza profilu PG (stack_role=pg_profile) nie ma katalogu — kanał rynku
  // powstaje w tej samej transakcji (ROLLBACK), z tym samym kluczem
  // `metadata.gp_market_id`, którym rynek wiąże kanał na żywym stacku.
  const id = `sc_s26_${marketId}_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
  await trx("sales_channel").insert({
    id,
    name: `story-2-6 ${marketId}`,
    metadata: JSON.stringify({ gp_market_id: marketId }),
  });
  return id;
}

async function insertProduct(
  trx: Knex,
  id: string,
  token: string,
  marketId: string,
  salesChannelId: string
) {
  await trx("product").insert({
    id,
    title: `${token} ${marketId}`,
    handle: `${token}-${id}`,
    status: "published",
    metadata: JSON.stringify({ gp: { market_id: marketId } }),
  });
  await trx("product_sales_channel").insert({
    id: `prodsc_${id}`,
    product_id: id,
    sales_channel_id: salesChannelId,
  });
}

beforeAll(() => {
  if (!/_test$/.test(databaseName(DATABASE_URL))) {
    throw new Error("[story-2-6] DATABASE_URL must point at a *_test database (gp-test stack)");
  }
  db = knex({
    client: "pg",
    connection: { connectionString: DATABASE_URL },
    pool: { min: 1, max: 2 },
  });
});

afterAll(async () => {
  await db?.destroy();
});

async function inRollback(fn: (trx: Knex.Transaction) => Promise<void>) {
  const trx = await db.transaction();
  try {
    await fn(trx);
  } finally {
    await trx.rollback();
  }
}

describe("Story 2.6 — search market scoping (PG *_test)", () => {
  it("AC2/AC4: produkt testmarketb w kanale bonbeauty NIE wychodzi w wyszukiwaniu bonbeauty", async () => {
    await inRollback(async (trx) => {
      const token = `gp26tok${Date.now()}`;
      const scBb = await channelFor(trx, "bonbeauty");
      const scTmb = await channelFor(trx, "testmarketb");
      await insertProduct(trx, `prod_s26_bb_${token}`, token, "bonbeauty", scBb);
      await insertProduct(trx, `prod_s26_leak_${token}`, token, "testmarketb", scBb);
      await insertProduct(trx, `prod_s26_tmb_${token}`, token, "testmarketb", scTmb);

      const own = await searchProductIdsForSalesChannel(
        trx,
        { salesChannelId: scBb, marketId: "bonbeauty" },
        { query: token, offset: 0, limit: 20 }
      );
      expect(own.productIds).toEqual([`prod_s26_bb_${token}`]);
      expect(own.count).toBe(1);
      expect(own.productIds).not.toContain(`prod_s26_leak_${token}`);
      expect(own.productIds).not.toContain(`prod_s26_tmb_${token}`);

      const other = await searchProductIdsForSalesChannel(
        trx,
        { salesChannelId: scTmb, marketId: "testmarketb" },
        { query: token, offset: 0, limit: 20 }
      );
      expect(other.productIds).toEqual([`prod_s26_tmb_${token}`]);
    });
  });

  it("kontrola dodatnia: produkt bez rynku w metadanych zostaje w zakresie kanału (lustro listingu)", async () => {
    await inRollback(async (trx) => {
      const token = `gp26nom${Date.now()}`;
      const scBb = await channelFor(trx, "bonbeauty");
      const id = `prod_s26_nomarket_${token}`;
      await trx("product").insert({
        id,
        title: token,
        handle: `${token}-nm`,
        status: "published",
        metadata: JSON.stringify({ gp: {} }),
      });
      await trx("product_sales_channel").insert({
        id: `prodsc_${id}`,
        product_id: id,
        sales_channel_id: scBb,
      });
      const own = await searchProductIdsForSalesChannel(
        trx,
        { salesChannelId: scBb, marketId: "bonbeauty" },
        { query: token, offset: 0, limit: 20 }
      );
      expect(own.productIds).toEqual([id]);
    });
  });

  it("filterProductIdsForSalesChannel: mieszane id zawężone do kanału bonbeauty", async () => {
    await inRollback(async (trx) => {
      const token = `gp26flt${Date.now()}`;
      const scBb = await channelFor(trx, "bonbeauty");
      const scTmb = await channelFor(trx, "testmarketb");
      await insertProduct(trx, `prod_f26_bb_${token}`, token, "bonbeauty", scBb);
      await insertProduct(trx, `prod_f26_tmb_${token}`, token, "testmarketb", scTmb);
      const filtered = await filterProductIdsForSalesChannel(trx, scBb, [
        `prod_f26_bb_${token}`,
        `prod_f26_tmb_${token}`,
      ]);
      expect(filtered.ids).toEqual([`prod_f26_bb_${token}`]);
    });
  });

  it("runda 2 (HIGH/MEDIUM): zbiór ID listingu ma warstwę rynku — obcy produkt w kanale bonbeauty poza zbiorem", async () => {
    await inRollback(async (trx) => {
      const token = `gp26lst${Date.now()}`;
      const scBb = await channelFor(trx, "bonbeauty");
      await insertProduct(trx, `prod_l26_bb1_${token}`, token, "bonbeauty", scBb);
      await insertProduct(trx, `prod_l26_bb2_${token}`, token, "bonbeauty", scBb);
      await insertProduct(trx, `prod_l26_leak_${token}`, token, "testmarketb", scBb);

      const scoped = await listProductIdsForSalesChannel(trx, scBb, "bonbeauty");
      expect([...scoped].sort()).toEqual([
        `prod_l26_bb1_${token}`,
        `prod_l26_bb2_${token}`,
      ]);
      expect(scoped).not.toContain(`prod_l26_leak_${token}`);

      // Kontrola: sam kanał (bez rynku) przepuszcza obcy produkt — to jest luka,
      // którą zamyka warstwa rynku.
      const channelOnly = await listProductIdsForSalesChannel(trx, scBb);
      expect(channelOnly).toContain(`prod_l26_leak_${token}`);
    });
  });
});