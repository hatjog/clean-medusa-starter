/**
 * Story 3.6, fix R2 — seed i reconciliation przed instalacją hooka z Story 3.7.
 * Jedno połączenie z PG_CONNECTION, jawna rola i GUC z istniejącego ALS.
 * Nie łata puli ani nie uruchamia obserwacji bez routera/event busa.
 */
import { marketContextStorage } from "./market-context"
import { RlsMarketContextRequiredError } from "./rls-pool-hook"
import { RlsConnectionSourceError, type RlsConnectionSource, type RlsPoolClient } from "./rls-connection-source"

export async function withScopedRlsConnection<T>(
  source: Pick<RlsConnectionSource, "connect">,
  work: (client: RlsPoolClient) => Promise<T>,
): Promise<T> {
  const ctx = marketContextStorage.getStore()
  if (!ctx?.market_id) throw new RlsMarketContextRequiredError("missing_market_context")
  if (!/^[a-zA-Z0-9_-]+$/.test(ctx.market_id)) {
    throw new RlsMarketContextRequiredError("invalid_market_id")
  }
  if (!ctx.instance_id) throw new RlsMarketContextRequiredError("missing_instance_id")
  if (!/^[a-zA-Z0-9_-]+$/.test(ctx.instance_id)) {
    throw new RlsMarketContextRequiredError("invalid_instance_id")
  }

  const client = await source.connect()
  if (typeof client.releaseAsync !== "function") {
    client.release()
    throw new RlsConnectionSourceError("Scoped RLS wymaga oczekiwalnego zwolnienia PG_CONNECTION")
  }
  let rollbackFailure: unknown
  let operationFailure: unknown
  try {
    await client.query("SET ROLE medusa_store")
    await client.query("SELECT set_config('app.gp_market_id', $1, false)", [ctx.market_id])
    await client.query("SELECT set_config('app.gp_instance_id', $1, false)", [ctx.instance_id])
    return await work(client)
  } catch (error) {
    operationFailure = error
    // Writer może zostawić przerwaną transakcję. RESET musi nastąpić po ROLLBACK.
    try {
      await client.query("ROLLBACK")
    } catch (rollbackError) {
      rollbackFailure = rollbackError
    }
    throw error
  } finally {
    try {
      if (rollbackFailure) throw rollbackFailure
      await client.query("RESET app.gp_market_id")
      await client.query("RESET app.gp_instance_id")
      await client.query("RESET ROLE")
    } catch (cleanupError) {
      try {
        await client.releaseAsync(cleanupError)
      } catch (releaseError) {
        throw new AggregateError([operationFailure, cleanupError, releaseError].filter(Boolean), "Scoped RLS: operacja lub sprzątanie i zwolnienie nieudane")
      }
      if (operationFailure) {
        throw new AggregateError([operationFailure, cleanupError], "Scoped RLS: operacja i sprzątanie nieudane")
      }
      throw cleanupError
    }
    try {
      await client.releaseAsync()
    } catch (releaseError) {
      if (operationFailure) {
        throw new AggregateError([operationFailure, releaseError], "Scoped RLS: operacja i zwolnienie nieudane")
      }
      throw releaseError
    }
  }
}
