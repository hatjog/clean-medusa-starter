import { marketContextStorage, resolveRuntimeInstanceId } from "../../packages/api/src/lib/market-context"
import { assertSystemMarketHookArmed } from "../../packages/api/src/lib/system-market-hook-guard"

/** Only this isolated saga fixture: fixed market, never derived from a header. */
export function withStory83Market<T>(work: () => T): T {
  assertSystemMarketHookArmed()
  const instanceId = resolveRuntimeInstanceId()
  if (!instanceId) throw new Error("GP_STORY83_INSTANCE_REQUIRED")
  return marketContextStorage.run({ market_id: "story83", instance_id: instanceId,
    system: { surface: "workflow", name: "story-8-3-isolated-fixture" } }, work)
}

export function fixtureStoreKeyHook(original: (...args: any[]) => unknown) {
  return (...args: any[]) => withStory83Market(() => original(...args))
}
