/**
 * gp-core/service.ts — GP core module service.
 *
 * Story v160-1-7.1: vendor status values use the Mercur 2 seller lifecycle
 * enum (`pending_approval`, `open`, `suspended`, `terminated`). The SQL alias
 * remains `vendor_status` only to preserve the existing DTO shape.
 */
import { ContainerRegistrationKeys, Modules } from "@medusajs/framework/utils"
import { createHash } from "node:crypto"

import { Pool, PoolClient } from "pg"

import { GP_MARKET_SESSION_VAR } from "../../lib/rls-pool-hook"
import { resolveRlsConnectionSource, RlsConnectionSourceError, type RlsConnectionSource, type RlsPoolClient } from "../../lib/rls-connection-source"
import { withScopedRlsConnection } from "../../lib/rls-scoped-connection"
import { runInSystemMarketContext, SystemMarketContextError } from "../../lib/system-market-context"

import {
  MARKET_CREATED_EVENT,
  MARKET_UPDATED_EVENT,
  buildMarketCreatedEnvelope,
  buildMarketRecordChanges,
  buildMarketUpdatePatch,
  buildMarketUpdatedEnvelope,
  normalizeNullable,
  type MarketMutableField,
} from "./market-lifecycle-events"

import {
  AssignVendorToMarketInput,
  CreateMarketInput,
  CreateVendorInput,
  Entitlement,
  EntitlementCreateDto,
  GpCoreMarket,
  GpCoreMarketDetail,
  GpCoreMarketRecord,
  GpCoreModuleOptions,
  GpCoreVendor,
  GpCoreVendorMarketAssignment,
  GpCoreVendorMarketAssignmentDetail,
  RedemptionCreateDto,
  UpdateMarketInput,
  UpsertUserMarketMembershipInput,
  UpsertUserVendorMembershipInput,
} from "./models"

export class NotImplementedError extends Error {
  constructor(storyId: string) {
    super(`Not implemented — see ${storyId}`)
    this.name = "NotImplementedError"
  }
}

/**
 * Sprzedawca Mercura bez mapowania na vendora GP (v1.15.0 Story 5.8, AC1).
 *
 * To jest ODMOWA AUTORYZACYJNA, nie brak implementacji: żądanie jest poprawnie
 * uwierzytelnione, ale tożsamość, na którą się powołuje, nie istnieje po
 * stronie GP. `501` był tu podwójnie mylący — sugerował, że wina leży po
 * stronie serwera i że wystarczy poczekać na dopisanie kodu.
 */
export class VendorNotMappedError extends Error {
  readonly code = "VENDOR_NOT_MAPPED"
  readonly mercur_seller_id: string
  readonly instance_id: string

  constructor(mercurSellerId: string, instanceId: string) {
    super(
      `sprzedawca Mercura '${mercurSellerId}' nie ma mapowania na vendora GP ` +
        `w zakresie instance_id='${instanceId}' (gp_core.vendor_seller_mappings)`
    )
    this.name = "VendorNotMappedError"
    this.mercur_seller_id = mercurSellerId
    this.instance_id = instanceId
  }
}

export class MarketContextRequiredError extends Error {
  readonly code = "MARKET_CONTEXT_REQUIRED"

  constructor() {
    super("MARKET_CONTEXT_REQUIRED")
    this.name = "MarketContextRequiredError"
  }
}

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
const GP_CORE_RUNTIME_ROLE = "gp_core_runtime"

type Queryable = Pick<RlsPoolClient, "query">
type EventBusLike = {
  emit: (message: unknown) => Promise<unknown>
}
type LoggerLike = {
  info?: (message: string) => void
  warn?: (message: string) => void
  error?: (message: string) => void
}
type MarketSelector = { id: string } | { instance_id: string; slug: string }

type MarketRow = GpCoreMarketRecord

type AssignmentRow = GpCoreVendorMarketAssignment & {
  vendor_instance_id: string
  vendor_name: string
  vendor_status: MercurSellerStatus
  vendor_created_at: Date | string
  vendor_updated_at: Date | string
}

type MercurSellerStatus = "pending_approval" | "open" | "suspended" | "terminated"

function replaceDatabaseName(databaseUrl: string, databaseName: string): string {
  const parsed = new URL(databaseUrl)
  parsed.pathname = `/${databaseName}`
  return parsed.toString()
}

function deterministicUuid(seed: string): string {
  const hex = createHash("sha1").update(seed).digest("hex").slice(0, 32)
  const normalized = [
    hex.slice(0, 8),
    hex.slice(8, 12),
    `5${hex.slice(13, 16)}`,
    `${((parseInt(hex.slice(16, 18), 16) & 0x3f) | 0x80).toString(16)}${hex.slice(18, 20)}`,
    hex.slice(20, 32),
  ]

  return normalized.join("-")
}

function mapMarketRow(row: MarketRow): GpCoreMarket {
  return {
    id: row.id,
    instance_id: row.instance_id,
    name: row.name,
    slug: row.slug,
    status: row.status,
    sales_channel_id: row.sales_channel_id,
    payload_vendor_id: row.payload_vendor_id,
    created_at: row.created_at,
    updated_at: row.updated_at,
  }
}

function mapAssignmentRow(row: AssignmentRow): GpCoreVendorMarketAssignmentDetail {
  return {
    id: row.id,
    instance_id: row.instance_id,
    vendor_id: row.vendor_id,
    market_id: row.market_id,
    status: row.status,
    created_at: row.created_at,
    updated_at: row.updated_at,
    vendor: {
      id: row.vendor_id,
      instance_id: row.vendor_instance_id,
      name: row.vendor_name,
      status: row.vendor_status,
      created_at: row.vendor_created_at,
      updated_at: row.vendor_updated_at,
    },
  }
}

export function resolveGpCoreDatabaseUrl(explicit?: string): string {
  const direct = explicit ?? process.env.GP_CORE_DATABASE_URL
  if (direct) {
    return direct
  }

  if (process.env.DATABASE_URL) {
    return replaceDatabaseName(process.env.DATABASE_URL, "gp_core")
  }

  return "postgres://postgres:postgres@localhost:5432/gp_core"
}

export function resolveMercurDatabaseUrl(explicit?: string): string {
  const direct = explicit ?? process.env.GP_MERCUR_DATABASE_URL
  if (direct) {
    return direct
  }

  if (process.env.DATABASE_URL) {
    return process.env.DATABASE_URL
  }

  if (process.env.GP_CORE_DATABASE_URL) {
    return replaceDatabaseName(process.env.GP_CORE_DATABASE_URL, "gp_mercur")
  }

  return "postgres://postgres:postgres@localhost:5432/gp_mercur"
}

export function resolveGpCoreRlsEnforced(raw = process.env.GP_CORE_RLS_ENFORCED): boolean {
  return raw === "true" || raw === "1"
}

/**
 * Zakres `instance_id` dla zapytań do `gp_core.*` (v1.15.0 Story 5.8).
 *
 * Domyślka `gp-dev` NIE jest tu zgadywaniem tożsamości — jest tą samą
 * domyślką, której używa CAŁA rodzina skryptów `gp-config-sync-*`
 * (`process.env.GP_INSTANCE_ID ?? "gp-dev"`). Drugi, inny domyślny zakres
 * oznaczałby, że rezolucja vendora patrzy w inny wycinek bazy niż zasiew.
 */
export function resolveGpCoreInstanceId(explicit?: string): string {
  return resolveGpCoreInstanceIdWithSource(explicit).value
}

/** Skąd realnie pochodzi zakres — nośnik, nie tylko wartość. */
export type GpCoreInstanceIdSource = "option" | "env" | "default"

/**
 * Ta sama rezolucja co {@link resolveGpCoreInstanceId}, ale zwraca też NOŚNIK
 * (review-fix cyklu 1, LOW).
 *
 * Po co: w środowisku bez `GP_INSTANCE_ID` i bez opcji modułu zakres schodzi
 * na `gp-dev`, w którym poza devem NIE MA żadnego mapowania — więc CAŁA
 * powierzchnia `/vendor/*` odmawia `403 VENDOR_NOT_MAPPED` komunikatem
 * wskazującym na DANE („to konto nie jest powiązane z salonem"), podczas gdy
 * realną przyczyną jest KONFIGURACJA. Zachowanie zostaje fail-closed; zmienia
 * się to, że przyczyna przestaje być niewidoczna dla operatora.
 */
export function resolveGpCoreInstanceIdWithSource(explicit?: string): {
  value: string
  source: GpCoreInstanceIdSource
} {
  const fromOption = typeof explicit === "string" ? explicit.trim() : ""
  if (fromOption.length > 0) return { value: fromOption, source: "option" }

  const fromEnv = (process.env.GP_INSTANCE_ID ?? "").trim()
  if (fromEnv.length > 0) return { value: fromEnv, source: "env" }

  return { value: "gp-dev", source: "default" }
}

export default class GpCoreService {
  private readonly container_: Record<string, any>
  private readonly moduleOptions_: GpCoreModuleOptions
  private corePool_: Pool | null = null
  private mercurPool_: RlsConnectionSource | null = null

  constructor(
    container: Record<string, any> = {},
    moduleOptions: GpCoreModuleOptions = {},
    moduleDeclaration: { options?: GpCoreModuleOptions } = {}
  ) {
    this.container_ = container
    this.moduleOptions_ = {
      ...(moduleDeclaration?.options ?? {}),
      ...(moduleOptions ?? {}),
    }
  }

  /** Zakres `instance_id` — z opcji modułu albo z `GP_INSTANCE_ID`. */
  private get instanceId_(): string {
    return resolveGpCoreInstanceId(this.moduleOptions_.instanceId)
  }

  private get logger_(): LoggerLike {
    return this.resolveContainerDependency<LoggerLike>("logger") ?? console
  }

  private get eventBus_(): EventBusLike | null {
    const eventBus = this.resolveContainerDependency<EventBusLike>(Modules.EVENT_BUS)
    return eventBus && typeof eventBus.emit === "function" ? eventBus : null
  }

  private resolveContainerDependency<T = unknown>(key: string): T | null {
    const direct = this.container_?.[key]
    if (direct) {
      return direct as T
    }

    if (typeof this.container_?.resolve === "function") {
      try {
        const resolved = this.container_.resolve(key)
        return (resolved ?? null) as T | null
      } catch (_error) {
        return null
      }
    }

    return null
  }

  getCorePool(): Pool {
    if (!this.corePool_) {
      this.corePool_ = new Pool({
        connectionString: resolveGpCoreDatabaseUrl(this.moduleOptions_.databaseUrl),
      })
    }

    return this.corePool_
  }

  private getMercurPool(): RlsConnectionSource {
    if (!this.mercurPool_) {
      this.mercurPool_ = resolveRlsConnectionSource(
        this.container_, ContainerRegistrationKeys.PG_CONNECTION, this.logger_,
      )
    }

    return this.mercurPool_
  }

  private async queryOne<T>(executor: Queryable, sql: string, params: any[] = []): Promise<T | null> {
    const result = await executor.query(sql, params)
    return (result.rows[0] ?? null) as T | null
  }

  private async queryMany<T>(executor: Queryable, sql: string, params: any[] = []): Promise<T[]> {
    const result = await executor.query(sql, params)
    return result.rows as T[]
  }

  private async emitEventOrThrow<T>(name: string, data: T): Promise<void> {
    if (!this.eventBus_) {
      throw new Error("gp_core event bus is required to emit market lifecycle events")
    }

    await this.eventBus_.emit({ name, data })
  }

  private requireMarketContext(marketId: string | null | undefined): string {
    if (typeof marketId !== "string" || marketId.trim().length === 0) {
      throw new MarketContextRequiredError()
    }
    // Validate UUID format to surface malformed IDs early (before ::uuid cast in PG) —
    // consistent with SAFE_ID_RE validation in rls-pool-hook.ts (LOW-2, ADR-141 §2).
    if (!UUID_RE.test(marketId)) {
      throw new MarketContextRequiredError()
    }

    return marketId
  }

  private async setTransactionMarketContext(client: PoolClient, marketId: string): Promise<void> {
    await client.query(`SELECT set_config('${GP_MARKET_SESSION_VAR}', $1, true)`, [marketId])
  }

  private async setTransactionRuntimeRole(client: PoolClient): Promise<void> {
    await client.query(`SET LOCAL ROLE ${GP_CORE_RUNTIME_ROLE}`)
  }

  private async selectMarketRecord(
    selector: MarketSelector,
    client?: Queryable
  ): Promise<GpCoreMarketRecord | null> {
    const selectCols =
      "id, instance_id, name, slug, status, sales_channel_id, payload_vendor_id, created_at, updated_at"

    if ("id" in selector) {
      return await this.queryOne<GpCoreMarketRecord>(
        client ?? this.getCorePool(),
        `SELECT ${selectCols} FROM gp_core.markets WHERE id = $1`,
        [selector.id]
      )
    }

    return await this.queryOne<GpCoreMarketRecord>(
      client ?? this.getCorePool(),
      `SELECT ${selectCols} FROM gp_core.markets WHERE instance_id = $1 AND slug = $2`,
      [selector.instance_id, selector.slug]
    )
  }

  async dispose(): Promise<void> {
    const tasks: Promise<unknown>[] = []

    if (this.corePool_) {
      tasks.push(this.corePool_.end())
      this.corePool_ = null
    }

    this.mercurPool_ = null

    await Promise.allSettled(tasks)
  }

  // PRE-FLIP PRECONDITION (Story 1.4 / ADR-141 §8): callers that read/write
  // RLS-protected tables (entitlements, redemptions, entitlement_audit_log) MUST
  // supply marketId here, or use withMarketContext. Callers that only touch
  // non-RLS tables (e.g. markets) may omit marketId — but MUST be audited before
  // the Story-1.4 enforcement flip to avoid silent 0-row returns post-flip.
  async withTransaction<T>(
    work: (client: PoolClient) => Promise<T>,
    marketId?: string | null
  ): Promise<T> {
    const client = await this.getCorePool().connect()

    try {
      await client.query("BEGIN")
      if (resolveGpCoreRlsEnforced()) {
        await this.setTransactionRuntimeRole(client)
      }
      if (marketId !== undefined) {
        await this.setTransactionMarketContext(client, this.requireMarketContext(marketId))
      }
      const result = await work(client)
      await client.query("COMMIT")
      return result
    } catch (error) {
      await client.query("ROLLBACK")
      throw error
    } finally {
      client.release()
    }
  }

  async withMarketContext<T>(
    marketId: string | null | undefined,
    work: (client: PoolClient) => Promise<T>
  ): Promise<T> {
    const requiredMarketId = this.requireMarketContext(marketId)

    return await this.withTransaction(work, requiredMarketId)
  }

  async listMarkets(instanceId?: string): Promise<GpCoreMarket[]> {
    const rows = await this.queryMany<MarketRow>(
      this.getCorePool(),
      `
        SELECT id, instance_id, name, slug, status, sales_channel_id, payload_vendor_id, created_at, updated_at
        FROM gp_core.markets
        WHERE ($1::text IS NULL OR instance_id = $1)
        ORDER BY slug ASC
      `,
      [instanceId ?? null]
    )

    return rows.map(mapMarketRow)
  }

  async getMarketBySlug(instanceId: string, slug: string, client?: Queryable): Promise<GpCoreMarketRecord | null> {
    return await this.queryOne<GpCoreMarketRecord>(
      client ?? this.getCorePool(),
      `
        SELECT id, instance_id, name, slug, status, sales_channel_id, payload_vendor_id, created_at, updated_at
        FROM gp_core.markets
        WHERE instance_id = $1 AND slug = $2
      `,
      [instanceId, slug]
    )
  }

  private async getMarketRow(slug: string, instanceId?: string, client?: Queryable): Promise<MarketRow | null> {
    return await this.queryOne<MarketRow>(
      client ?? this.getCorePool(),
      `
        SELECT id, instance_id, name, slug, status, sales_channel_id, payload_vendor_id, created_at, updated_at
        FROM gp_core.markets
        WHERE slug = $1
          AND ($2::text IS NULL OR instance_id = $2)
      `,
      [slug, instanceId ?? null]
    )
  }

  async getMarket(slug: string, instanceId?: string): Promise<GpCoreMarketDetail | null> {
    const row = await this.getMarketRow(slug, instanceId)
    if (!row) {
      return null
    }

    const assignments = await this.queryMany<AssignmentRow>(
      this.getCorePool(),
      `
        SELECT
          a.id,
          a.instance_id,
          a.vendor_id,
          a.market_id,
          a.status,
          a.created_at,
          a.updated_at,
          v.instance_id AS vendor_instance_id,
          v.name AS vendor_name,
          v.status AS vendor_status,
          v.created_at AS vendor_created_at,
          v.updated_at AS vendor_updated_at
        FROM gp_core.vendor_market_assignments a
        INNER JOIN gp_core.vendors v ON v.id = a.vendor_id
        WHERE a.market_id = $1
        ORDER BY v.name ASC
      `,
      [row.id]
    )

    return {
      ...mapMarketRow(row),
      assignments: assignments.map(mapAssignmentRow),
    }
  }

  // market_id = admin-cross-market: gp_core.markets IS the market config table — no per-market ALS filter applicable (AR44 §admin-exclusion)
  async createMarket(input: CreateMarketInput, client?: Queryable): Promise<GpCoreMarketRecord> {
    if (!client) {
      return await this.withTransaction((transactionClient) => this.createMarket(input, transactionClient))
    }

    const market = await this.queryOne<GpCoreMarketRecord>(
      client,
      `
        INSERT INTO gp_core.markets (
          id,
          instance_id,
          name,
          slug,
          status,
          sales_channel_id,
          payload_vendor_id
        )
        VALUES (
          COALESCE($1::uuid, gen_random_uuid()),
          $2,
          $3,
          $4,
          $5,
          $6,
          $7
        )
        RETURNING id, instance_id, name, slug, status, sales_channel_id, payload_vendor_id, created_at, updated_at
      `,
      [
        input.id ?? null,
        input.instance_id,
        input.name,
        input.slug,
        input.status ?? "active",
        normalizeNullable(input.sales_channel_id),
        normalizeNullable(input.payload_vendor_id),
      ]
    )

    if (!market) {
      throw new Error(`Failed to create market '${input.slug}'`)
    }

    const createdEnvelope = buildMarketCreatedEnvelope({ market })

    // CAVEAT: Medusa EventBus is not transactional — emit happens inside the
    // DB transaction but the bus (Redis/in-memory) is not rolled back on
    // ROLLBACK.  A proper outbox pattern is needed for production atomicity.
    // See: specs/architecture/eventing-standard.md §3
    await this.emitEventOrThrow(MARKET_CREATED_EVENT, createdEnvelope)

    return market
  }

  /**
   * Raw upsert without lifecycle event emission.
   * Use createMarket() / updateMarket() for event-driven flows.
   * Retained only for legacy migration paths where event emission is undesirable.
   *
   * market_id = admin-cross-market: operates on gp_core.markets config table — ALS filter not applicable (AR44 §admin-exclusion)
   */
  async upsertMarket(input: CreateMarketInput, client?: Queryable): Promise<GpCoreMarketRecord> {
    const market = await this.queryOne<GpCoreMarketRecord>(
      client ?? this.getCorePool(),
      `
        INSERT INTO gp_core.markets (
          id,
          instance_id,
          name,
          slug,
          status,
          sales_channel_id,
          payload_vendor_id
        )
        VALUES (
          COALESCE($1::uuid, gen_random_uuid()),
          $2,
          $3,
          $4,
          $5,
          $6,
          $7
        )
        ON CONFLICT (instance_id, slug)
        DO UPDATE
        SET name = EXCLUDED.name,
            status = EXCLUDED.status,
            sales_channel_id = EXCLUDED.sales_channel_id,
            payload_vendor_id = EXCLUDED.payload_vendor_id,
            updated_at = now()
        RETURNING id, instance_id, name, slug, status, sales_channel_id, payload_vendor_id, created_at, updated_at
      `,
      [
        input.id ?? null,
        input.instance_id,
        input.name,
        input.slug,
        input.status ?? "active",
        normalizeNullable(input.sales_channel_id),
        normalizeNullable(input.payload_vendor_id),
      ]
    )

    if (!market) {
      throw new Error(`Failed to upsert market '${input.slug}'`)
    }

    return market
  }

  // market_id = admin-cross-market: UPDATE gp_core.markets by id/slug selector — config table, ALS filter not applicable (AR44 §admin-exclusion)
  async updateMarket(
    selector: MarketSelector,
    update: UpdateMarketInput,
    client?: Queryable
  ): Promise<GpCoreMarketRecord> {
    const selectCols =
      "id, instance_id, name, slug, status, sales_channel_id, payload_vendor_id, created_at, updated_at"

    if (!client) {
      return await this.withTransaction((transactionClient) =>
        this.updateMarket(selector, update, transactionClient)
      )
    }

    const currentMarket = await this.selectMarketRecord(selector, client)
    if (!currentMarket) {
      throw new Error("Market not found")
    }

    const patch = buildMarketUpdatePatch(currentMarket, update)
    const assignments = Object.entries(patch) as Array<[MarketMutableField, unknown]>

    if (assignments.length === 0) {
      return currentMarket
    }

    const setSql = assignments
      .map(([column], index) => `${column} = $${index + 1}`)
      .join(", ") + ", updated_at = now()"
    const values = assignments.map(([, value]) => value)
    const whereSql = "id" in selector
      ? `id = $${values.length + 1}`
      : `instance_id = $${values.length + 1} AND slug = $${values.length + 2}`

    const params = "id" in selector
      ? [...values, selector.id]
      : [...values, selector.instance_id, selector.slug]

    const market = await this.queryOne<GpCoreMarketRecord>(
      client,
      `
        UPDATE gp_core.markets
        SET ${setSql}
        WHERE ${whereSql}
        RETURNING ${selectCols}
      `,
      params
    )

    if (!market) {
      throw new Error("Market not found")
    }

    const changes = buildMarketRecordChanges(currentMarket, market)
    if (Object.keys(changes).length > 0) {
      const updatedEnvelope = buildMarketUpdatedEnvelope({
        before: currentMarket,
        after: market,
        changes,
        updatedBy: update.updated_by ?? "system",
      })

      // CAVEAT: same non-transactional emit caveat as createMarket — see above
      await this.emitEventOrThrow(MARKET_UPDATED_EVENT, updatedEnvelope)
    }

    return market
  }

  async getVendor(vendorId: string, client?: Queryable): Promise<GpCoreVendor | null> {
    return await this.queryOne<GpCoreVendor>(
      client ?? this.getCorePool(),
      `
        SELECT id, instance_id, name, status, created_at, updated_at
        FROM gp_core.vendors
        WHERE id = $1
      `,
      [vendorId]
    )
  }

  /**
   * Producent mapowania `sprzedawca Mercura -> vendor GP` (v1.15.0, DW-15-173).
   *
   * == Dlaczego to musialo powstac ==
   * `resolveVendorId` czytal `gp_core.vendor_seller_mappings` od Story 5.x, a jego
   * wlasny komentarz twierdzil, ze „mapowanie istnieje w bazie od poczatku". Nie
   * istnialo: jedyne `INSERT`-y do tej tabeli w calym repo lezaly w PLIKU TESTOWYM,
   * ktory zaklada sobie wlasne wiersze. Zmierzone 2026-08-11 na zywym stacku —
   * tabela PUSTA, a `GET /vendor/vouchers/<kod>/lookup` z panelu konczyl sie
   * `403 VENDOR_NOT_MAPPED` dla KAZDEGO sprzedawcy. Uprzaz dostarczala dokladnie
   * to, czego brakowalo produkcji, i przez to ukrywala brak.
   *
   * == Skad bierze sie `vendor_id` ==
   * NIE z nowej kolumny i NIE z nazwy wyswietlanej. Identyfikator vendora GP jest
   * DETERMINISTYCZNA funkcja klucza konfiguracyjnego (`buildSeedVendorId`), a tym
   * kluczem jest slug salonu — ta sama wartosc, ktora niesie `vendors[].vendor_id`
   * w konfiguracji rynku i `handle` sprzedawcy w Mercurze. Lacznik wiec juz
   * istnial; brakowalo wylacznie zapisu relacji.
   *
   * Klucz `(instance_id, mercur_seller_id)` jest unikalny, wiec ponowny przebieg
   * synchronizacji jest idempotentny, a przepiecie sprzedawcy na innego vendora
   * jest AKTUALIZACJA, nie duplikatem.
   */
  // market_id = admin-cross-market: mapowanie vendor<->seller jest konfiguracja cross-market (AR44 §admin-exclusion)
  async upsertVendorSellerMapping(
    input: { instance_id: string; vendor_key: string; mercur_seller_id: string },
    client?: Queryable
  ): Promise<{ vendor_id: string; action: "created" | "updated" }> {
    const vendorId = this.buildSeedVendorId(input.instance_id, input.vendor_key)
    const row = await this.queryOne<{ vendor_id: string; inserted: boolean }>(
      client ?? this.getCorePool(),
      `
        INSERT INTO gp_core.vendor_seller_mappings (instance_id, vendor_id, mercur_seller_id, sync_status, synced_at)
        VALUES ($1, $2, $3, 'SYNCED', now())
        ON CONFLICT (instance_id, mercur_seller_id)
        DO UPDATE
        SET vendor_id = EXCLUDED.vendor_id,
            sync_status = 'SYNCED',
            synced_at = now()
        RETURNING vendor_id, (xmax = 0) AS inserted
      `,
      [input.instance_id, vendorId, input.mercur_seller_id]
    )
    if (!row) {
      throw new Error(
        `Failed to upsert vendor-seller mapping for '${input.vendor_key}' -> '${input.mercur_seller_id}'`
      )
    }
    return { vendor_id: row.vendor_id, action: row.inserted ? "created" : "updated" }
  }

  buildSeedVendorId(instanceId: string, vendorKey: string): string {
    return deterministicUuid(`vendor:${instanceId}:${vendorKey}`)
  }

  // market_id = admin-cross-market: gp_core.vendors is cross-market vendor config — ALS filter not applicable (AR44 §admin-exclusion)
  async createVendor(input: CreateVendorInput, client?: Queryable): Promise<GpCoreVendor> {
    const vendor = await this.queryOne<GpCoreVendor>(
      client ?? this.getCorePool(),
      `
        INSERT INTO gp_core.vendors (id, instance_id, name, status)
        VALUES (COALESCE($1::uuid, gen_random_uuid()), $2, $3, $4)
        RETURNING id, instance_id, name, status, created_at, updated_at
      `,
      [input.id ?? null, input.instance_id, input.name, input.status ?? "onboarded"]
    )

    if (!vendor) {
      throw new Error(`Failed to create vendor '${input.name}'`)
    }

    return vendor
  }

  // market_id = admin-cross-market: vendor upsert on gp_core.vendors config table — ALS filter not applicable (AR44 §admin-exclusion)
  async upsertVendor(
    input: CreateVendorInput & { vendor_key: string },
    client?: Queryable
  ): Promise<GpCoreVendor> {
    const vendorId = input.id ?? this.buildSeedVendorId(input.instance_id, input.vendor_key)
    const vendor = await this.queryOne<GpCoreVendor>(
      client ?? this.getCorePool(),
      `
        INSERT INTO gp_core.vendors (id, instance_id, name, status)
        VALUES ($1, $2, $3, $4)
        ON CONFLICT (id)
        DO UPDATE
        SET name = EXCLUDED.name,
            status = EXCLUDED.status,
            updated_at = now()
        RETURNING id, instance_id, name, status, created_at, updated_at
      `,
      [vendorId, input.instance_id, input.name, input.status ?? "onboarded"]
    )

    if (!vendor) {
      throw new Error(`Failed to upsert vendor '${input.vendor_key}'`)
    }

    return vendor
  }

  async listVendors(marketId: string): Promise<GpCoreVendor[]> {
    return await this.queryMany<GpCoreVendor>(
      this.getCorePool(),
      `
        SELECT v.id, v.instance_id, v.name, v.status, v.created_at, v.updated_at
        FROM gp_core.vendors v
        INNER JOIN gp_core.vendor_market_assignments a ON a.vendor_id = v.id
        WHERE a.market_id = $1
        ORDER BY v.name ASC
      `,
      [marketId]
    )
  }

  async getVendorMarketAssignment(
    instanceId: string,
    vendorId: string,
    marketId: string,
    client?: Queryable
  ): Promise<GpCoreVendorMarketAssignment | null> {
    return await this.queryOne<GpCoreVendorMarketAssignment>(
      client ?? this.getCorePool(),
      `
        SELECT id, instance_id, vendor_id, market_id, status, created_at, updated_at
        FROM gp_core.vendor_market_assignments
        WHERE instance_id = $1 AND vendor_id = $2 AND market_id = $3
      `,
      [instanceId, vendorId, marketId]
    )
  }

  // market_id = input.market_id (explicit assignment parameter — admin config operation on gp_core; ALS not applicable per AR44 §admin-exclusion)
  async assignVendorToMarket(
    input: AssignVendorToMarketInput,
    client?: Queryable
  ): Promise<GpCoreVendorMarketAssignment> {
    const assignment = await this.queryOne<GpCoreVendorMarketAssignment>(
      client ?? this.getCorePool(),
      `
        INSERT INTO gp_core.vendor_market_assignments (id, instance_id, vendor_id, market_id, status)
        VALUES (COALESCE($1::uuid, gen_random_uuid()), $2, $3, $4, $5)
        RETURNING id, instance_id, vendor_id, market_id, status, created_at, updated_at
      `,
      [input.id ?? null, input.instance_id, input.vendor_id, input.market_id, input.status ?? "active"]
    )

    if (!assignment) {
      throw new Error(
        `Failed to assign vendor '${input.vendor_id}' to market '${input.market_id}'`
      )
    }

    return assignment
  }

  // market_id = input.market_id (explicit upsert parameter — admin config operation on gp_core; ALS not applicable per AR44 §admin-exclusion)
  async upsertVendorToMarket(
    input: AssignVendorToMarketInput,
    client?: Queryable
  ): Promise<GpCoreVendorMarketAssignment> {
    const assignment = await this.queryOne<GpCoreVendorMarketAssignment>(
      client ?? this.getCorePool(),
      `
        INSERT INTO gp_core.vendor_market_assignments (id, instance_id, vendor_id, market_id, status)
        VALUES (COALESCE($1::uuid, gen_random_uuid()), $2, $3, $4, $5)
        ON CONFLICT (instance_id, vendor_id, market_id)
        DO UPDATE
        SET status = EXCLUDED.status,
            updated_at = now()
        RETURNING id, instance_id, vendor_id, market_id, status, created_at, updated_at
      `,
      [input.id ?? null, input.instance_id, input.vendor_id, input.market_id, input.status ?? "active"]
    )

    if (!assignment) {
      throw new Error(
        `Failed to upsert assignment for vendor '${input.vendor_id}' and market '${input.market_id}'`
      )
    }

    return assignment
  }

  // --- User Membership Methods (accounts sync) ---

  // market_id = input.market_id (explicit membership parameter — admin accounts-sync operation; ALS not applicable per AR44 §admin-exclusion)
  async upsertUserMarketMembership(
    input: UpsertUserMarketMembershipInput,
    client?: Queryable
  ): Promise<{ id: string; user_id: string; instance_id: string; market_id: string; role: string }> {
    const row = await this.queryOne<{
      id: string
      user_id: string
      instance_id: string
      market_id: string
      role: string
      status: string
      created_at: Date | string
    }>(
      client ?? this.getCorePool(),
      `
        INSERT INTO gp_core.user_market_memberships (user_id, instance_id, market_id, role)
        VALUES ($1, $2, $3, $4)
        ON CONFLICT (user_id, instance_id, market_id)
        DO UPDATE
        SET role = EXCLUDED.role
        RETURNING id, user_id, instance_id, market_id, role, status, created_at
      `,
      [input.user_id, input.instance_id, input.market_id, input.role]
    )

    if (!row) {
      throw new Error(
        `Failed to upsert user_market_membership for user '${input.user_id}' and market '${input.market_id}'`
      )
    }

    return row
  }

  // market_id = admin-cross-market: vendor membership is instance-scoped; ALS not applicable (AR44 §admin-exclusion)
  async upsertUserVendorMembership(
    input: UpsertUserVendorMembershipInput,
    client?: Queryable
  ): Promise<{ id: string; user_id: string; instance_id: string; vendor_id: string; role: string }> {
    const row = await this.queryOne<{
      id: string
      user_id: string
      instance_id: string
      vendor_id: string
      role: string
      status: string
      created_at: Date | string
    }>(
      client ?? this.getCorePool(),
      `
        INSERT INTO gp_core.user_vendor_memberships (user_id, instance_id, vendor_id, role)
        VALUES ($1, $2, $3, $4)
        ON CONFLICT (user_id, instance_id, vendor_id)
        DO UPDATE
        SET role = EXCLUDED.role
        RETURNING id, user_id, instance_id, vendor_id, role, status, created_at
      `,
      [input.user_id, input.instance_id, input.vendor_id, input.role]
    )

    if (!row) {
      throw new Error(
        `Failed to upsert user_vendor_membership for user '${input.user_id}' and vendor '${input.vendor_id}'`
      )
    }

    return row
  }

  // --- Entitlement Domain Stubs (Story 1.2) ---

  /**
   * @planned ADR-052 — entitlement issuance via Mercur→gp_core event flow (checkout→issue).
   * This stub will be implemented when event-driven integration is built.
   */
  async createEntitlement(_dto: EntitlementCreateDto): Promise<Entitlement> {
    throw new NotImplementedError("Story 1.3")
  }

  /**
   * @deprecated ADR-052 — salon entitlement operations live in apps/web (direct gp_core access).
   * This stub is a historical placeholder from before the gp_core/gp_mercur DB separation was established.
   * Do NOT implement here. If Mercur needs entitlement operations, design a bridge (ADR-052 Option B).
   */
  async claimVoucher(_claimToken: string, _customerId: string): Promise<Entitlement> {
    throw new NotImplementedError("Story 1.3")
  }

  /**
   * @deprecated ADR-052 — salon entitlement operations live in apps/web (direct gp_core access).
   * This stub is a historical placeholder from before the gp_core/gp_mercur DB separation was established.
   * Do NOT implement here. If Mercur needs entitlement operations, design a bridge (ADR-052 Option B).
   */
  async verifyVoucher(_voucherCode: string): Promise<Entitlement> {
    throw new NotImplementedError("Story 1.3")
  }

  /**
   * @deprecated ADR-052 — salon entitlement operations live in apps/web (direct gp_core access).
   * This stub is a historical placeholder from before the gp_core/gp_mercur DB separation was established.
   * Do NOT implement here. If Mercur needs entitlement operations, design a bridge (ADR-052 Option B).
   */
  async redeemVoucher(_dto: RedemptionCreateDto): Promise<Entitlement> {
    throw new NotImplementedError("Story 1.3")
  }

  /**
   * `mercur_seller_id` → `vendor_id` (v1.15.0 Story 5.8, AC1, FR-10a).
   *
   * == Dlaczego to NIE JEST operacja objęta blokadą ADR-052 ==
   * Sąsiednie stuby (`claimVoucher`, `verifyVoucher`, `redeemVoucher`,
   * `searchVouchers`, `voidEntitlement`) są oznaczone `@deprecated ADR-052`,
   * bo są operacjami UPRAWNIENIOWYMI — te mają żyć w apps/web. Ta metoda nie
   * jest operacją uprawnieniową, tylko REZOLUCJĄ TOŻSAMOŚCI, i dlatego jako
   * jedyna z tej grupy adnotacji ADR-052 nigdy nie miała. Do tej story rzucała
   * `NotImplementedError("Story 1.3")`, a `lib/vendor-auth.ts` zamieniał ten
   * wyjątek na `501` — czyli KAŻDE uwierzytelnione żądanie `/vendor/*`
   * odbijało się o „not implemented", zanim dotarło do handlera.
   *
   * Mapowanie istnieje w bazie od początku:
   * `gp_core.vendor_seller_mappings (instance_id, vendor_id, mercur_seller_id)`
   * z unikalnością `(instance_id, mercur_seller_id)` — zakres `instance_id`
   * jest więc częścią klucza, a nie ozdobnikiem.
   *
   * == Brak mapowania jest ODMOWĄ ==
   * Nie `501` (to nie jest brak implementacji) i nie zgadywany identyfikator
   * (fallback na wartość współdzieloną zniknął w Story 5.4 i nie wraca).
   * „Vendor nieznany" jest stanem AUTORYZACYJNYM, więc wychodzi nazwanym
   * wyjątkiem {@link VendorNotMappedError}.
   */
  async resolveVendorId(mercurSellerId: string, client?: Queryable): Promise<string> {
    const sellerId = typeof mercurSellerId === "string" ? mercurSellerId.trim() : ""
    if (!sellerId) {
      throw new VendorNotMappedError("", this.instanceId_)
    }

    const instanceId = this.instanceId_
    const row = await this.queryOne<{ vendor_id: string }>(
      client ?? this.getCorePool(),
      `SELECT vendor_id
         FROM gp_core.vendor_seller_mappings
        WHERE instance_id = $1 AND mercur_seller_id = $2`,
      [instanceId, sellerId]
    )

    if (!row) {
      // Odmowa zostaje fail-closed, ale operator ma zobaczyć, że zakres mógł
      // zejść na DOMYŚLKĘ — bo wtedy „brak mapowania" jest objawem braku
      // `GP_INSTANCE_ID`, a nie braku danych (review-fix cyklu 1, LOW).
      const { source } = resolveGpCoreInstanceIdWithSource(
        this.moduleOptions_.instanceId
      )
      if (source === "default") {
        this.logger_.warn?.(
          `gp_core.resolveVendorId: brak mapowania dla sellera ${sellerId} ` +
            `w zakresie instance_id="${instanceId}" pochodzącym z DOMYŚLKI ` +
            `(ani opcja modułu \`instanceId\`, ani GP_INSTANCE_ID nie są ustawione). ` +
            `Poza dev to najczęstsza przyczyna 403 VENDOR_NOT_MAPPED na CAŁEJ ` +
            `powierzchni /vendor/* — sprawdź konfigurację, zanim zaczniesz szukać danych.`
        )
      }
      throw new VendorNotMappedError(sellerId, instanceId)
    }

    return row.vendor_id
  }

  /**
   * @deprecated ADR-052 — salon entitlement operations live in apps/web (direct gp_core access).
   * This stub is a historical placeholder from before the gp_core/gp_mercur DB separation was established.
   * Do NOT implement here. If Mercur needs entitlement operations, design a bridge (ADR-052 Option B).
   */
  async searchVouchers(_query: { market_id?: string; vendor_id?: string; status?: string }): Promise<Entitlement[]> {
    throw new NotImplementedError("Story 1.3")
  }

  /**
   * @deprecated ADR-052 — salon entitlement operations live in apps/web (direct gp_core access).
   * This stub is a historical placeholder from before the gp_core/gp_mercur DB separation was established.
   * Do NOT implement here. If Mercur needs entitlement operations, design a bridge (ADR-052 Option B).
   */
  async voidEntitlement(_entitlementId: string, _reason: string): Promise<Entitlement> {
    throw new NotImplementedError("Story 1.3")
  }

  /**
   * @deprecated ADR-052 — salon entitlement operations live in apps/web (direct gp_core access).
   * This stub is a historical placeholder from before the gp_core/gp_mercur DB separation was established.
   * Do NOT implement here. If Mercur needs entitlement operations, design a bridge (ADR-052 Option B).
   */
  async refundEntitlement(_entitlementId: string, _reason: string): Promise<Entitlement> {
    throw new NotImplementedError("Story 1.3")
  }

  async healthCheck(): Promise<{ core: boolean; mercur: boolean }> {
    const result = { core: false, mercur: false }

    try {
      await this.getCorePool().query("SELECT 1")
      result.core = true
    } catch (error) {
      this.logger_.warn?.(`gp_core health check failed (core pool): ${String(error)}`)
    }

    try {
      await this.getMercurPool().query("SELECT 1")
      result.mercur = true
    } catch (error) {
      this.logger_.warn?.(`gp_core health check failed (mercur pool): ${String(error)}`)
    }

    return result
  }

  /**
   * @deprecated v1.9.0 Wave F6 / Epic-2 HIGH-01 + CC-2 #1 — System 1
   * elimination. Admin entitlement search has migrated to
   * `VoucherService.adminSearchEntitlements` (Layer 4 / gp_mercur per
   * ADR-099). This method is preserved as a runtime-rejected stub so any
   * accidental re-wiring fails loud instead of silently re-querying the
   * deprecated `gp_core.entitlements` table.
   *
   * See:
   * - `specs/adr/2026-05-24-entitlement-system-1-elimination.md` (proposed)
   * - `api/v1/admin/entitlements/route.ts` (new System 2 wiring)
   * - `GP/backend/packages/api/src/modules/voucher/service.ts#adminSearchEntitlements`
   */
  async adminSearchEntitlements(
    _q: string
  ): Promise<import("@/lib/contracts/admin.js").EntitlementAdminView[]> {
    throw new NotImplementedError(
      "gpCore.adminSearchEntitlements is deprecated (ADR-052 + new ADR " +
        "entitlement-system-1-elimination). Use VoucherService.adminSearchEntitlements."
    )
  }

  /**
   * @internal — preserved for legacy tests that exercise the email-path math.
   * Production code does NOT reach this method.
   */
  async _legacyAdminSearchEntitlementsForTests(q: string): Promise<import("@/lib/contracts/admin.js").EntitlementAdminView[]> {
    const isEmailSearch = q.includes("@")
    const startMs = Date.now()

    if (isEmailSearch) {
      return this.adminSearchByEmail(q, startMs)
    }

    return this.adminSearchDirect(q, startMs)
  }

  private async adminSearchByEmail(
    email: string,
    startMs: number
  ): Promise<import("@/lib/contracts/admin.js").EntitlementAdminView[]> {
    // Step 1: Find order_ids in Mercur DB by buyer_email (ILIKE for case-insensitive)
    const orderRows = await this.queryMany<{ id: string }>(
      this.getMercurPool(),
      `SELECT id FROM public.order WHERE buyer_email ILIKE $1 LIMIT 100`,
      [`%${email}%`]
    )

    if (!orderRows.length) {
      this.logger_.info?.(`[admin.entitlement.search] query_type=email result_count=0 duration_ms=${Date.now() - startMs}`)
      return []
    }

    const orderIds = orderRows.map((r) => r.id)

    // Step 2: Fetch entitlements from gp_core by order_id list
    const entitlements = await this.queryMany<import("@/lib/contracts/admin.js").EntitlementAdminView & { raw_id: string }>(
      this.getCorePool(),
      `
        SELECT
          e.id,
          e.status,
          e.voucher_code,
          e.claim_token,
          e.order_id,
          e.face_value_minor,
          e.remaining_minor,
          e.currency,
          e.product_name,
          e.vendor_name,
          e.created_at,
          e.expires_at,
          e.claimed_at,
          e.last_redeemed_at
        FROM entitlements e
        WHERE e.order_id = ANY($1)
        ORDER BY e.created_at DESC
        LIMIT 200
      `,
      [orderIds]
    )

    const result = await this.enrichEntitlements(entitlements)
    this.logger_.info?.(`[admin.entitlement.search] query_type=email result_count=${result.length} duration_ms=${Date.now() - startMs}`)
    return result
  }

  private async adminSearchDirect(
    q: string,
    startMs: number
  ): Promise<import("@/lib/contracts/admin.js").EntitlementAdminView[]> {
    // Direct path: ILIKE on voucher_code, exact match on claim_token and order_id
    const entitlements = await this.queryMany<import("@/lib/contracts/admin.js").EntitlementAdminView>(
      this.getCorePool(),
      `
        SELECT
          e.id,
          e.status,
          e.voucher_code,
          e.claim_token,
          e.order_id,
          e.face_value_minor,
          e.remaining_minor,
          e.currency,
          e.product_name,
          e.vendor_name,
          e.created_at,
          e.expires_at,
          e.claimed_at,
          e.last_redeemed_at
        FROM entitlements e
        WHERE e.voucher_code ILIKE $1
           OR e.claim_token = $2
           OR e.order_id = $2
        ORDER BY e.created_at DESC
        LIMIT 100
      `,
      [`%${q}%`, q]
    )

    const result = await this.enrichEntitlements(entitlements)
    this.logger_.info?.(`[admin.entitlement.search] query_type=direct result_count=${result.length} duration_ms=${Date.now() - startMs}`)
    return result
  }

  private async enrichEntitlements(
    entitlements: import("@/lib/contracts/admin.js").EntitlementAdminView[]
  ): Promise<import("@/lib/contracts/admin.js").EntitlementAdminView[]> {
    if (!entitlements.length) return []

    const ids = entitlements.map((e) => e.id)

    // Fetch redemptions for all entitlements in one query
    const redemptions = await this.queryMany<{
      id: string
      entitlement_id: string
      amount_minor: number
      vendor_id: string
      redeemed_at: string
      idempotency_key: string
    }>(
      this.getCorePool(),
      `
        SELECT id, entitlement_id, amount_minor, vendor_id, redeemed_at, idempotency_key
        FROM redemptions
        WHERE entitlement_id = ANY($1)
        ORDER BY redeemed_at ASC
      `,
      [ids]
    )

    // Fetch audit log entries (table may not exist yet — graceful skip)
    let auditEntries: Array<{
      id: string
      entitlement_id: string
      action: string
      actor: string
      reason: string | null
      created_at: string
    }> = []

    try {
      auditEntries = await this.queryMany<{
        id: string
        entitlement_id: string
        action: string
        actor: string
        reason: string | null
        created_at: string
      }>(
        this.getCorePool(),
        `
          SELECT id, entitlement_id, action, actor, reason, created_at
          FROM entitlement_audit_log
          WHERE entitlement_id = ANY($1)
          ORDER BY created_at ASC
        `,
        [ids]
      )
    } catch {
      // entitlement_audit_log table may not exist yet
    }

    // Group by entitlement_id
    const redemptionsByEntitlement = new Map<string, typeof redemptions>()
    const auditByEntitlement = new Map<string, typeof auditEntries>()

    for (const r of redemptions) {
      const list = redemptionsByEntitlement.get(r.entitlement_id) ?? []
      list.push(r)
      redemptionsByEntitlement.set(r.entitlement_id, list)
    }

    for (const a of auditEntries) {
      const list = auditByEntitlement.get(a.entitlement_id) ?? []
      list.push(a)
      auditByEntitlement.set(a.entitlement_id, list)
    }

    return entitlements.map((e) => ({
      ...e,
      created_at: e.created_at ? new Date(e.created_at).toISOString() : e.created_at,
      expires_at: e.expires_at ? new Date(e.expires_at).toISOString() : null,
      claimed_at: e.claimed_at ? new Date(e.claimed_at).toISOString() : null,
      last_redeemed_at: e.last_redeemed_at ? new Date(e.last_redeemed_at).toISOString() : null,
      redemptions: (redemptionsByEntitlement.get(e.id) ?? []).map((r) => ({
        id: r.id,
        amount_minor: r.amount_minor,
        vendor_id: r.vendor_id,
        redeemed_at: new Date(r.redeemed_at).toISOString(),
        idempotency_key: r.idempotency_key,
      })),
      audit_log: (auditByEntitlement.get(e.id) ?? []).map((a) => ({
        id: a.id,
        action: a.action,
        actor: a.actor,
        reason: a.reason,
        created_at: new Date(a.created_at).toISOString(),
      })),
    }))
  }

  async findSalesChannelId(marketId: string): Promise<string | null> {
    try {
      const [result] = await runInSystemMarketContext({
        markets: [marketId],
        instanceId: this.moduleOptions_.instanceId,
        origin: { surface: "workflow", name: "gp-core.findSalesChannelId" },
        logger: this.logger_,
      }, async () => withScopedRlsConnection(this.getMercurPool(), async (client) => {
        const byMetadata = await this.queryOne<{ id: string }>(
          client,
          `
            SELECT id
            FROM public.sales_channel
            WHERE COALESCE(metadata->>'gp_market_id', '') = $1
            ORDER BY id ASC
            LIMIT 1
          `,
          [marketId]
        )

        if (byMetadata?.id) {
          return byMetadata.id
        }

        const fallback = await this.queryOne<{ id: string }>(
          client,
          `
            SELECT id
            FROM public.sales_channel
            WHERE name = 'Default Sales Channel'
            ORDER BY id ASC
            LIMIT 1
          `
        )

        return fallback?.id ?? null
      }))
      return result
    } catch (error) {
      if (error instanceof RlsConnectionSourceError || error instanceof SystemMarketContextError) throw error
      this.logger_.warn?.(`gp_core sales channel lookup failed for '${marketId}': ${String(error)}`)
      return null
    }
  }
}
