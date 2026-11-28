/**
 * v1.17.0 Story 3.6 (fix po S1-R6) — instalacja hooka RLS dla powierzchni,
 * które pozyskują połączenie z PG_CONNECTION PRZED pierwszym żądaniem HTTP
 * (loader modułu przy boocie, job w procesie worker).
 *
 * Żywe miejsce instalacji hooka (`ensureRlsPoolHook`) jest leniwe — przy
 * pierwszym żądaniu procesu. Powierzchnia bootowa, która tylko ustawia ALS
 * (`runInSystemMarketContext`), dostałaby więc surowe połączenie właściciela,
 * bez `SET ROLE medusa_store` i bez GUC rynku. Ta funkcja instaluje hook na
 * TYM SAMYM PG_CONNECTION (ta sama ścieżka co middleware, także tryb obserwacji
 * z guardem KU-53.9) i sprawdza, że hook naprawdę jest — inaczej nazwany błąd.
 */
import { ensureRlsPoolHook } from "./rls-observation-mode"
import { isRlsPoolHookInstalled, type HookLogger } from "./rls-pool-hook"

export const RLS_POOL_HOOK_NOT_INSTALLED = "GP_RLS_POOL_HOOK_NOT_INSTALLED" as const

export class RlsPoolHookNotInstalledError extends Error {
  readonly code = RLS_POOL_HOOK_NOT_INSTALLED
  constructor(readonly consumer: string) {
    super(
      `[${consumer}] hook RLS nie jest zainstalowany na PG_CONNECTION — ` +
        "połączenie nie dostałoby roli medusa_store ani GUC rynku; odmowa zamiast " +
        "zapisu poza RLS (AD-53 pkt 6, ADR-252)",
    )
    this.name = "RlsPoolHookNotInstalledError"
  }
}

type PgConnectionWithClient = { client?: unknown }

/**
 * Instaluje hook RLS na `pgConnection` (idempotentnie) i wymaga, by był
 * zainstalowany. `pgConnection` to surowy PG_CONNECTION (knex z `.client`).
 */
export async function requireRlsPoolHook(
  pgConnection: unknown,
  consumer: string,
  logger?: HookLogger,
): Promise<void> {
  const pg = pgConnection as PgConnectionWithClient | null | undefined
  await ensureRlsPoolHook(pg as Parameters<typeof ensureRlsPoolHook>[0], logger)
  if (!isRlsPoolHookInstalled(pg as Parameters<typeof isRlsPoolHookInstalled>[0])) {
    throw new RlsPoolHookNotInstalledError(consumer)
  }
}
