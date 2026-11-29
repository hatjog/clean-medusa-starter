import { marketContextStorage } from "./market-context"
import { runInSystemMarketContext, SystemMarketContextError } from "./system-market-context"

type ScriptArgs = { args?: string[] }
export type ScriptMarketArguments = "config" | "first-market" | "env"

function flag(args: readonly string[], name: string): string | undefined {
  const inline = args.find((arg) => arg.startsWith(`--${name}=`) || arg.startsWith(`${name}=`))
  if (inline) return inline.slice(inline.indexOf("=") + 1)
  const index = args.indexOf(`--${name}`)
  return index < 0 ? undefined : args[index + 1]
}

/** Establish the ordinary ALS carrier BEFORE invoking a Medusa exec entrypoint.
 * Positional conventions belong to each script; no implicit market is admitted.
 * A nested orchestrator stage may inherit a scope, but cannot change it.
 */
export function withMedusaExecMarketContext<A extends ScriptArgs, T>(
  name: string,
  work: (input: A) => Promise<T>,
  argumentMode: ScriptMarketArguments = "env",
): (input: A) => Promise<T> {
  return async (input) => {
    const args = input.args ?? []
    const inherited = marketContextStorage.getStore()
    const remainingArgs = args.filter((arg, index) => {
      if (/^(?:--)?(?:instance|market)=/.test(arg)) return false
      if (arg === "--instance" || arg === "--market") return false
      return args[index - 1] !== "--instance" && args[index - 1] !== "--market"
    })
    const isPositional = (arg: string | undefined): arg is string => typeof arg === "string" && arg.length > 0 && !arg.startsWith("--") && !/^(?:instance|market)=/.test(arg)
    const hasConfigPositionals = argumentMode === "config" && isPositional(args[0])
    const configScopeWidth = hasConfigPositionals ? (isPositional(args[1]) ? 2 : 1) : 0
    const declaredMarket = flag(args, "market")
    const firstMarketIndex = argumentMode === "first-market" && (declaredMarket === undefined || isPositional(args[0]))
      ? remainingArgs.findIndex((arg) => isPositional(arg)) : -1
    const positionalMarket = configScopeWidth === 2 ? args[1] : firstMarketIndex >= 0 ? remainingArgs[firstMarketIndex] : undefined
    const positionalInstance = hasConfigPositionals ? args[0] : undefined
    const market = declaredMarket ?? positionalMarket ?? process.env.GP_MARKET_ID ?? inherited?.market_id
    const instance = (argumentMode !== "env" ? flag(args, "instance") : undefined) ?? positionalInstance ?? process.env.GP_INSTANCE_ID ?? inherited?.instance_id
    if (inherited && (inherited.market_id !== market || inherited.instance_id !== instance)) {
      throw new SystemMarketContextError("market_id_invalid", `${name}: declared script scope conflicts with inherited context`)
    }
    // Existing config entrypoints parse the first two arguments themselves.
    // Relay the resolved scope rather than letting their historical defaults
    // choose a different market inside an inherited orchestrator context.
    const scopedInput = argumentMode === "config"
      ? { ...input, args: [instance ?? "", market ?? "", ...remainingArgs.slice(configScopeWidth)] }
      : argumentMode === "first-market"
        ? { ...input, args: [market ?? "", ...remainingArgs.filter((_arg, index) => index !== firstMarketIndex)] }
        : input
    const [result] = await runInSystemMarketContext(
      { markets: market ? [market] : [], instanceId: instance, origin: { surface: "workflow", name: `medusa-exec:${name}` }, logger: console },
      () => work(scopedInput),
    )
    return result
  }
}

/** seed takes an explicit list; each invocation receives ONLY its own market. */
export function withSeedMarkets<A extends ScriptArgs, T>(name: string, work: (input: A) => Promise<T>): (input: A) => Promise<void> {
  return async (input) => {
    const requested = input.args?.length ? input.args : (process.env.GP_MARKETS ?? process.env.GP_MARKET_ID ?? "").split(",")
    const markets = [...new Set(requested.map((market) => market.trim()).filter(Boolean))]
    const inherited = marketContextStorage.getStore()
    if (inherited && (markets.length !== 1 || markets[0] !== inherited.market_id || (process.env.GP_INSTANCE_ID && process.env.GP_INSTANCE_ID !== inherited.instance_id))) {
      throw new SystemMarketContextError("market_id_invalid", `${name}: declared seed scope conflicts with inherited context`)
    }
    await runInSystemMarketContext(
      { markets, instanceId: process.env.GP_INSTANCE_ID ?? inherited?.instance_id, origin: { surface: "workflow", name: `medusa-exec:${name}` }, logger: console },
      (market) => work({ ...input, args: [market] }),
    )
  }
}
