import { marketContextStorage, resolveRuntimeInstanceId } from "./market-context"
import { runInSystemMarketContext } from "./system-market-context"

/** Persisted with compensation data; replay never discovers its market via DB. */
export type WorkflowMarketScope = { market_id: string; instance_id: string }

export class WorkflowMarketContextError extends Error {
  readonly error_code = "GP_WORKFLOW_MARKET_CONTEXT_DENIED"
  constructor(readonly operation: string, reason: string) {
    super(`${operation}: ${reason}`)
    this.name = "WorkflowMarketContextError"
  }
}

/** The input and an existing HTTP/system context must describe the same scope. */
export async function runInWorkflowMarketContext<T>(
  declaredMarket: string | null | undefined,
  operation: string,
  work: (scope: WorkflowMarketScope) => Promise<T>,
  savedScope?: WorkflowMarketScope,
): Promise<T> {
  const ambient = marketContextStorage.getStore()
  const marketId = declaredMarket ?? savedScope?.market_id ?? ambient?.market_id
  const instanceId = savedScope?.instance_id ?? ambient?.instance_id ?? resolveRuntimeInstanceId()
  if (!marketId || !/^[a-zA-Z0-9_-]+$/.test(marketId) || !instanceId || !/^[a-zA-Z0-9_-]+$/.test(instanceId)) {
    throw new WorkflowMarketContextError(operation, "explicit market and instance required before acquire")
  }
  if ((ambient?.market_id && ambient.market_id !== marketId)
    || (ambient?.instance_id && ambient.instance_id !== instanceId)
    || (savedScope && (savedScope.market_id !== marketId || savedScope.instance_id !== instanceId))) {
    throw new WorkflowMarketContextError(operation, "input, ambient and compensation scopes conflict")
  }
  const scope = { market_id: marketId, instance_id: instanceId }
  const [result] = await runInSystemMarketContext(
    { markets: [marketId], instanceId, origin: { surface: "workflow", name: operation } },
    () => work(scope),
  )
  return result
}
