import { withMedusaExecMarketContext } from "../lib/medusa-exec-market-context"
import { marketContextStorage } from "../lib/market-context"
import {
  isOutsideRoster,
  runPerRosterMarket,
  SYSTEM_ROSTER_ROW_OUTSIDE_ROSTER_CODE,
} from "../lib/system-market-roster"
/**
 * `gp-config-backfill-seller-columns` — idempotentna ścieżka naprawcza dla
 * sellerów, którym seed trafił do LUSTRA zamiast do kolumny encji.
 *
 * ## Po co
 *
 * Do review cyklu 4 `gp-config-sync-vendors` zapisywał pola `seed_if_empty`
 * wyłącznie w `metadata.gp.*`. `createPayload` nie zawierał `description`,
 * a ścieżka UPDATE pisała `gpMetaUpdate.description`. `GET /store/seller/:handle`
 * czyta kolumnę — więc opisy wygenerowane przez story 4.6 były na storefroncie
 * NIEWIDOCZNE (`"description": null` przy 402 znakach w lustrze).
 *
 * Sam sync po fixie naprawia to przy okazji (pusta kolumna = Case 3 → seed),
 * ale tylko dla vendorów, których config nadal deklaruje, i tylko przy pełnym
 * runie orchestratora. Ten skrypt robi dokładnie jedną rzecz, bez configu
 * i bez reszty etapów.
 *
 * ## Kontrakt własności (ADR-165)
 *
 * Przepisujemy rejestr → kolumna WYŁĄCZNIE gdy zachodzą wszystkie trzy:
 *   1. pole jest w `metadata.gp.seeded_fields` (czyli to MY je zasialiśmy),
 *   2. kolumna encji jest pusta (`null` / `""`),
 *   3. rejestr `metadata.gp.<pole>` ma niepustą wartość.
 *
 * Pusta kolumna nie zawiera niczyjej treści, więc to NIE jest nadpisanie pracy
 * vendora — to dokończenie zapisu, który nigdy nie doszedł do skutku. Każdy
 * inny układ jest pomijany i policzony w raporcie.
 *
 * ## Domyślnie NIC NIE PISZE
 *
 * Bez jawnego kanału zapisu skrypt jest planem. To celowo odwrotna domyślność
 * niż w `gp-config-sync-*`: skrypt naprawczy uruchamia się rzadko, zwykle na
 * bazie, o której ktoś już się martwi.
 *
 * ## Kanał zapisu: `backfill-apply` ∧ `GP_BACKFILL_APPLY=true`
 *
 * `medusa exec` parsuje argv yargs-em w trybie STRICT i odrzuca nieznane
 * flagi ZANIM dotrą do skryptu:
 *
 *     $ npx medusa exec ./…/gp-config-backfill-seller-columns.ts bonbeauty --apply
 *     error: Unknown argument: apply
 *
 * Separator `--` też nie pomaga. Udokumentowana wcześniej forma `--apply`
 * była więc nieosiągalna przez jedyną drogę uruchomienia, czyli skrypt nigdy
 * nie mógł zapisać — był w praktyce wyłącznie planem, mimo że jego jedynym
 * celem jest zapis. Kanałem operatorskim jest token pozycyjny wraz ze zmienną
 * środowiskową. Sama odziedziczona zmienna nie może zamienić planu w zapis:
 * obowiązuje koniunkcja argv ∧ env, tak jak dla kanału ADR-165.
 *
 * `--apply` nie jest kanałem: strict yargs `medusa exec` go odrzuca. Token
 * `backfill-apply` nie ma myślnika, więc przechodzi do skryptu.
 *
 * ## Użycie
 *
 *   # plan (nic nie zapisuje):
 *   pnpm gp-config-backfill-seller-columns bonbeauty
 *
 *   # zapis:
 *   GP_BACKFILL_APPLY=true pnpm gp-config-backfill-seller-columns bonbeauty backfill-apply
 *
 * Bez `marketId` iteruje po WSZYSTKICH rynkach rostera instancji, każdy pod
 * własnym kontekstem rynku (decyzja PO pkt 54); z `marketId` — tylko sellerzy
 * z `metadata.gp.market_id === marketId`.
 */

import { ExecArgs } from "@medusajs/framework/types"

// Jedna implementacja zapisu sellera dla obu skryptów — wariantów metod update
// w module sellera jest trzy i nie chcemy drugiego miejsca do rozjechania.
import { updateSellerRecord } from "./gp-config-sync-vendors"
/** Kanał środowiskowy włączający ZAPIS. Bez niego skrypt jest planem. */
export const BACKFILL_APPLY_ENV = "GP_BACKFILL_APPLY"
/** Pozycyjna połowa intencji; przechodzi przez strict yargs `medusa exec`. */
export const BACKFILL_APPLY_POSITIONAL = "backfill-apply"

export type BackfillApplyDecision = {
  enabled: boolean
  ignoredReason?: string
}

/**
 * Kanał zapisu jest dwustronny: token argv oznacza intencję konkretnego runu,
 * a env jest jawnym potwierdzeniem. Sama odziedziczona zmienna nie może
 * zamienić planu w zapis.
 */
export function resolveBackfillApply(args?: string[]): BackfillApplyDecision {
  const intentInArgs = args?.includes(BACKFILL_APPLY_POSITIONAL) === true
  const rawEnv = (process.env[BACKFILL_APPLY_ENV] ?? "").trim().toLowerCase()
  const envEnabled = rawEnv === "true" || rawEnv === "1" || rawEnv === "yes" || rawEnv === "on"

  if (intentInArgs && envEnabled) return { enabled: true }
  if (envEnabled) {
    return {
      enabled: false,
      ignoredReason:
        `${BACKFILL_APPLY_ENV}='${rawEnv}' ZIGNOROWANE: brak jawnej intencji ` +
        `'${BACKFILL_APPLY_POSITIONAL}' w argumentach. Kanał zapisu jest DWUSTRONNY, ` +
        "więc odziedziczona zmienna nie zmienia planu w zapis.",
    }
  }
  if (intentInArgs) {
    return {
      enabled: false,
      ignoredReason:
        `'${BACKFILL_APPLY_POSITIONAL}' ZIGNOROWANE: brak potwierdzenia ` +
        `${BACKFILL_APPLY_ENV}=true. Kanał zapisu jest DWUSTRONNY.`,
    }
  }
  return { enabled: false }
}

/** Pola seedowane, które mają WŁASNĄ kolumnę encji: rejestr → kolumna. */
const COLUMN_BACKED_SEED_FIELDS = [
  { seedField: "name", registryKey: "name", column: "name" },
  { seedField: "description", registryKey: "description", column: "description" },
  { seedField: "photo_url", registryKey: "photo_url", column: "logo" },
] as const

export type SellerColumnBackfillPlan = {
  seller_id: string
  handle: string | null
  /** Kolumny do zapisania wraz z wartością przepisywaną z rejestru. */
  columns: Record<string, string>
}

export type SellerColumnBackfillSummary = {
  ok: boolean
  apply: boolean
  market_id: string | null
  scanned: number
  planned: number
  applied: number
  skipped: {
    /** Kolumna już ma wartość — nie dotykamy (może być treścią vendora). */
    column_not_empty: number
    /** Pole nie jest w `seeded_fields` — nie nasze, nie ruszamy. */
    not_seeded: number
    /** Rejestr pusty — nie ma czego przepisać. */
    registry_empty: number
  }
  plans: SellerColumnBackfillPlan[]
  warnings: string[]
  /** Tryb rostera: wynik per rynek (porażka rynku = nazwana odmowa tylko dla niego). */
  markets?: Array<{ market_id: string; status: "ok" | "failed"; error_code?: string; error_class?: string }>
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}

function isBlank(value: unknown): boolean {
  return value === null || value === undefined || (typeof value === "string" && value.trim() === "")
}

/**
 * Czysta funkcja decyzyjna — cały kontrakt własności w jednym miejscu,
 * testowalny bez DB i bez kontenera Medusy.
 */
export function planSellerColumnBackfill(
  seller: Record<string, unknown>,
  counters: SellerColumnBackfillSummary["skipped"]
): SellerColumnBackfillPlan | null {
  const metadata = isRecord(seller.metadata) ? seller.metadata : {}
  const gp = isRecord(metadata.gp) ? metadata.gp : {}
  const seededFields = Array.isArray(gp.seeded_fields) ? (gp.seeded_fields as unknown[]) : []

  const columns: Record<string, string> = {}

  for (const field of COLUMN_BACKED_SEED_FIELDS) {
    if (!seededFields.includes(field.seedField)) {
      counters.not_seeded += 1
      continue
    }
    if (!isBlank(seller[field.column])) {
      // Kolumna ma treść — może być vendora, może być naszym seedem po fixie.
      // Tak czy inaczej backfill nie ma tu nic do roboty.
      counters.column_not_empty += 1
      continue
    }
    const registryValue = gp[field.registryKey]
    if (typeof registryValue !== "string" || registryValue.trim() === "") {
      counters.registry_empty += 1
      continue
    }
    columns[field.column] = registryValue
  }

  if (Object.keys(columns).length === 0) return null

  return {
    seller_id: String(seller.id ?? ""),
    handle: typeof seller.handle === "string" ? seller.handle : null,
    columns,
  }
}

function resolveService(container: any, keysToTry: string[]): any {
  const errors: string[] = []
  for (const key of keysToTry) {
    try {
      return container.resolve(key)
    } catch (e: any) {
      errors.push(`${key}: ${e?.message ?? String(e)}`)
    }
  }
  throw new Error(
    `Cannot resolve service. Tried keys: ${keysToTry.join(", ")}. Errors: ${errors.join(" | ")}`
  )
}

async function listSellers(sellerModuleService: any): Promise<Record<string, unknown>[]> {
  if (typeof sellerModuleService.list === "function") {
    return (await sellerModuleService.list({})) ?? []
  }
  if (typeof sellerModuleService.listSellers === "function") {
    return (await sellerModuleService.listSellers({})) ?? []
  }
  throw new Error("Seller module service exposes neither list() nor listSellers()")
}

type BackfillScope = {
  /** Rynek filtra sellerów; `null` tylko w trybie rostera (patrz niżej). */
  marketId: string | null
  /** Rynki rostera, gdy skrypt biegnie bez `marketId` (decyzja PO pkt 54). */
  roster?: readonly string[]
}

async function backfillSellersOfMarket(
  sellerModuleService: any,
  marketId: string,
  apply: boolean,
  summary: SellerColumnBackfillSummary
): Promise<void> {
  const allSellers = await listSellers(sellerModuleService)
  const sellers = allSellers.filter((seller) => sellerMarketId(seller) === marketId)

  for (const seller of sellers) {
    summary.scanned += 1
    const plan = planSellerColumnBackfill(seller, summary.skipped)
    if (!plan) continue

    summary.planned += 1
    summary.plans.push(plan)

    if (!apply) {
      console.log(
        `[plan] seller '${plan.handle ?? plan.seller_id}': backfill ${Object.keys(plan.columns).join(", ")}`
      )
      continue
    }

    try {
      await updateSellerRecord(sellerModuleService, plan.seller_id, plan.columns)
      summary.applied += 1
    } catch (error: any) {
      summary.warnings.push(
        `seller '${plan.handle ?? plan.seller_id}': backfill failed — ${error?.message ?? String(error)}`
      )
    }
  }
}

function sellerMarketId(seller: Record<string, unknown>): string | null {
  const metadata = isRecord(seller.metadata) ? seller.metadata : {}
  const gp = isRecord(metadata.gp) ? metadata.gp : {}
  return typeof gp.market_id === "string" && gp.market_id.trim() !== "" ? gp.market_id : null
}

function newSummary(apply: boolean, marketId: string | null, ignoredReason?: string): SellerColumnBackfillSummary {
  return {
    ok: true,
    apply,
    market_id: marketId,
    scanned: 0,
    planned: 0,
    applied: 0,
    skipped: { column_not_empty: 0, not_seeded: 0, registry_empty: 0 },
    plans: [],
    warnings: ignoredReason ? [ignoredReason] : [],
  }
}

function finishSummary(summary: SellerColumnBackfillSummary): SellerColumnBackfillSummary {
  summary.ok = summary.warnings.length === 0
  console.log(JSON.stringify(summary, null, 2))

  if (!summary.apply && summary.planned > 0) {
    console.log(
      `\n${summary.planned} seller(s) require a backfill. ` +
        `Re-run with ${BACKFILL_APPLY_ENV}=true and ${BACKFILL_APPLY_POSITIONAL} to write.`
    )
  }

  if (!summary.ok) {
    process.exitCode = 1
  }
  return summary
}

function resolveSellerService(container: any): any {
  return resolveService(container, [
    "seller",
    "sellerModuleService",
    "seller_module",
    "ISellerModuleService",
  ])
}

/** Ścieżka z jawnym rynkiem — biegnie pod nośnikiem AD-53 tego rynku. */
async function gpConfigBackfillSellerColumns({ container, args }: ExecArgs) {
  const positional = (args ?? []).filter((arg) => !arg.startsWith("--"))
  const marketId = (positional[0] ?? process.env.GP_MARKET_ID ?? "").trim() || null
  const applyDecision = resolveBackfillApply(args)
  const summary = newSummary(applyDecision.enabled, marketId, applyDecision.ignoredReason)
  if (!marketId) {
    // Nieosiągalne pod wrapperem AD-53 (brak rynku = odmowa wrappera); bez
    // domyślnego rynku, bez wyjątku AD-21.
    throw new Error("gp-config-backfill-seller-columns: brak marketId w kontekście rynku")
  }
  await backfillSellersOfMarket(resolveSellerService(container), marketId, applyDecision.enabled, summary)
  return finishSummary(summary)
}

const BACKFILL_ORIGIN = { surface: "workflow" as const, name: "medusa-exec:gp-config-backfill-seller-columns" }

/**
 * Story 1.5 AC1 — decyzja PO 2026-12-01 pkt 54 (`decisions-2026-11-22.md`):
 * bez `marketId` skrypt iteruje po WSZYSTKICH rynkach z rostera, każdy pod
 * własnym kontekstem rynku (AD-21/AD-53 bez wyjątku). „Wszyscy sellerzy” =
 * suma po rynkach rostera. Rynek, którego kontekst nie powstaje albo którego
 * przebieg pada, jest NAZWANĄ odmową tylko dla niego (`runPerRosterMarket`).
 * Seller z rynkiem spoza rostera (albo bez rynku) nie jest cicho pominięty:
 * nazwany warning `GP_SYSTEM_ROW_OUTSIDE_ROSTER` i niezerowy kod wyjścia.
 */
export async function gpConfigBackfillSellerColumnsAcrossRoster({ container, args }: ExecArgs) {
  const applyDecision = resolveBackfillApply(args)
  const apply = applyDecision.enabled
  const summary = newSummary(apply, null, applyDecision.ignoredReason)
  const sellerModuleService = resolveSellerService(container)
  const logger = { error: (m: string, meta?: unknown) => console.error(m, meta ?? "") }

  const outcomes = await runPerRosterMarket(container, BACKFILL_ORIGIN, logger, async (marketId, markets) => {
    // Odczyt również wymaga rynku przy aktywnym hooku RLS. Audyt wierszy
    // spoza rostera wykonujemy raz, w kontekście pierwszego rynku.
    if (marketId === markets[0]) {
      const outside = (await listSellers(sellerModuleService)).filter((seller) =>
        isOutsideRoster(sellerMarketId(seller), markets)
      )
      if (outside.length > 0) {
        summary.warnings.push(
          `${SYSTEM_ROSTER_ROW_OUTSIDE_ROSTER_CODE}: ${outside.length} seller(s) poza rosterem ` +
            `(${outside.map((s) => String(s.handle ?? s.id ?? "?")).join(", ")}) — brak kontekstu rynku, nieprzetworzeni`
        )
      }
    }
    await backfillSellersOfMarket(sellerModuleService, marketId, apply, summary)
    return marketId
  })

  summary.markets = outcomes.map((o) => ({
    market_id: o.market_id,
    status: o.status,
    ...(o.status === "failed" ? { error_code: o.error_code, error_class: o.error_class } : {}),
  }))
  for (const outcome of outcomes) {
    if (outcome.status === "failed") {
      summary.warnings.push(
        `${outcome.error_code}: rynek '${outcome.market_id}' odmówiony (${outcome.error_class}) — pozostałe rynki przetworzone`
      )
    }
  }

  return finishSummary(summary)
}

const marketScoped = withMedusaExecMarketContext(
  "gp-config-backfill-seller-columns",
  gpConfigBackfillSellerColumns,
  "first-market"
)

function hasDeclaredMarket(args: readonly string[]): boolean {
  if (args.some((arg) => arg === "--market" || /^(?:--)?market=/.test(arg))) return true
  const positional = args.filter(
    (arg) => arg.length > 0 && !arg.startsWith("--") && arg !== BACKFILL_APPLY_POSITIONAL && !/^instance=/.test(arg)
  )
  return positional.length > 0 || (process.env.GP_MARKET_ID ?? "").trim() !== "" || Boolean(marketContextStorage.getStore())
}

export default async function gpConfigBackfillSellerColumnsEntrypoint(input: ExecArgs) {
  return hasDeclaredMarket(input.args ?? [])
    ? marketScoped(input)
    : gpConfigBackfillSellerColumnsAcrossRoster(input)
}
