/**
 * Story 1.5 (v1.17.0, FR-32, AD-75, DW-15-381/DW-15-028) — cel syncu gp-config
 * bez cichych domyślek.
 *
 * Do tej pory każdy skrypt `gp-config-sync-*` rozwiązywał cel wzorcem
 * `args[0] ?? GP_INSTANCE_ID ?? "gp-dev"` / `args[1] ?? GP_MARKET_ID ?? "bonbeauty"`.
 * Uruchomienie bez celu NIE odmawiało — celowało po cichu w `gp-dev/bonbeauty`,
 * czyli w inną instancję i inny rynek niż ten, o który operator (nie) prosił.
 *
 * Reguła AD-75: sync bez rynku albo bez instancji kończy się NAZWANĄ odmową.
 * Jawne źródła celu to argv pozycyjne oraz zmienne `GP_INSTANCE_ID` /
 * `GP_MARKET_ID` (orkiestrator ustawia je dla etapów w `withStageEnv`, gp-cli
 * ustawia je dwustronnie w `buildCatalogSyncEnvOverride`). Literału domyślnego
 * nie ma i nie wolno go dodać — pilnuje tego bramka `sync-no-silent-defaults`.
 */

export const SYNC_TARGET_MISSING = "GP_SYNC_TARGET_MISSING" as const

export type SyncTargetField = "instance" | "market"

export class SyncTargetMissingError extends Error {
  readonly code = SYNC_TARGET_MISSING
  readonly stage: string
  readonly missing: SyncTargetField[]

  constructor(stage: string, missing: SyncTargetField[]) {
    super(
      `${SYNC_TARGET_MISSING}: ${stage} — brak celu syncu [${missing.join(", ")}]; ` +
        `podaj go jawnie (argv pozycyjne <instance> <market> albo GP_INSTANCE_ID/GP_MARKET_ID). ` +
        `Sync nie bierze domyślnej instancji ani rynku.`
    )
    this.name = "SyncTargetMissingError"
    this.stage = stage
    this.missing = missing
  }
}

function pick(positional: string | undefined, envValue: string | undefined): string {
  return (positional ?? envValue ?? "").trim()
}

/** Instancja z argv albo `GP_INSTANCE_ID`; brak = nazwana odmowa. */
export function requireSyncInstance(
  stage: string,
  positional: string | undefined,
  env: NodeJS.ProcessEnv = process.env
): string {
  const instanceId = pick(positional, env.GP_INSTANCE_ID)
  if (!instanceId) throw new SyncTargetMissingError(stage, ["instance"])
  return instanceId
}

/** Rynek z argv albo `GP_MARKET_ID`; brak = nazwana odmowa. */
export function requireSyncMarket(
  stage: string,
  positional: string | undefined,
  env: NodeJS.ProcessEnv = process.env
): string {
  const marketId = pick(positional, env.GP_MARKET_ID)
  if (!marketId) throw new SyncTargetMissingError(stage, ["market"])
  return marketId
}

/**
 * Pełny cel `[instance, market]`. Zgłasza OBA braki naraz, żeby operator nie
 * poprawiał wywołania dwa razy.
 */
export function requireSyncTarget(
  stage: string,
  args: string[] | undefined,
  env: NodeJS.ProcessEnv = process.env
): { instanceId: string; marketId: string } {
  const instanceId = pick(args?.[0], env.GP_INSTANCE_ID)
  const marketId = pick(args?.[1], env.GP_MARKET_ID)
  const missing: SyncTargetField[] = []
  if (!instanceId) missing.push("instance")
  if (!marketId) missing.push("market")
  if (missing.length > 0) throw new SyncTargetMissingError(stage, missing)
  return { instanceId, marketId }
}
