/** ADR-276: callbacki awaitowane przez łatkę loaderów, nigdy przez dispatcher hooków. */
import { ContainerRegistrationKeys as Keys, Modules } from "@medusajs/framework/utils"
import { ensureRlsPoolHook } from "../rls-observation-mode"
import { isRlsPoolHookInstalled } from "../rls-pool-hook"
import { registerSecretApiKeyAuthenticationAdapter } from "../secret-api-key-authentication"
import { beginClosedCoreSubscriberFilter } from "./closed-core-subscribers"
import { runPostHookTasks } from "./post-hook-tasks"

export const CORE_BOOT_PATCH_VERSION = "gp-core-boot@1"
type Container = { resolve: (key: string, options?: { allowUnregistered?: boolean }) => any }
type Rejection = { subscriberId: string; event: string }
type Dependencies = {
  prime: (container: any) => Promise<void>
  publish: (container: Container, app: any, rejected: Rejection[]) => void
}

export function createCoreBootPhases(deps: Dependencies) {
  type State = { filter?: ReturnType<typeof beginClosedCoreSubscriberFilter>; rejected?: Rejection[];
    synced?: boolean; armed?: object; published?: boolean }
  const states = new WeakMap<object, State>()
  const state = (container: Container) => {
    let s = states.get(container)
    if (!s) { s = {}; states.set(container, s) }
    return s
  }
  const order = () => new Error("GP_BOOT_PHASE_ORDER_REFUSED")
  function assertReady(container: Container) {
    const db = container.resolve(Keys.PG_CONNECTION)
    if (!db?.client || state(container).armed !== db.client || !isRlsPoolHookInstalled(db)) {
      throw new Error("GP_RLS_HOOK_NOT_ARMED")
    }
  }
  return {
    f2Begin(container: Container) {
      const s = state(container)
      if (s.filter || s.rejected || s.armed) throw order()
      s.filter = beginClosedCoreSubscriberFilter(container.resolve(Modules.EVENT_BUS))
    },
    f2End(container: Container) {
      const s = state(container); if (!s.filter) throw order()
      const filter = s.filter; delete s.filter
      s.rejected = filter.finish().rejected
    },
    f2Abort(container: Container) {
      const s = state(container); const filter = s.filter; delete s.filter
      filter?.abort()
    },
    async f3(container: Container) {
      const s = state(container); if (!s.rejected || s.synced || s.armed) throw order()
      try {
        for (const [key, marker] of [[Modules.RBAC, "__gpRbacLifecyclePatch"],
          [Modules.TRANSLATION, "__gpTranslationLifecyclePatch"]]) {
          const service = container.resolve(key, { allowUnregistered: true })
          // Wyłączony feature flag nie rejestruje usługi synchronizującej.
          if (!service) continue
          if (service[marker] !== CORE_BOOT_PATCH_VERSION || typeof service.__gpBootSync !== "function") {
            throw new Error(`GP_CORE_LIFECYCLE_PATCH_MISSING: ${key}`)
          }
          await service.__gpBootSync()
        }
        s.synced = true
      } catch {
        // Bez treści obcego błędu: może nieść SQL/URI z hasłem.
        throw new Error("GP_BOOT_PHASE_SYNC_FAILED")
      }
    },
    async f4(container: Container) {
      const s = state(container); if (!s.synced || s.armed) throw order()
      const db = container.resolve(Keys.PG_CONNECTION)
      registerSecretApiKeyAuthenticationAdapter(container.resolve(Modules.API_KEY), db)
      // Rejestr powstaje osobno w F5, również w trybie obserwacji.
      const env = { ...process.env }; delete env.GP_RLS_HOOK_RUNTIME_REGISTRY_OUT
      await ensureRlsPoolHook(db, container.resolve(Keys.LOGGER), env)
      if (!isRlsPoolHookInstalled(db)) throw new Error("GP_RLS_HOOK_NOT_ARMED")
      await deps.prime(container)
      await runPostHookTasks(db)
      s.armed = db.client
    },
    async ready(container: Container) { assertReady(container) },
    httpGuard(container: Container) {
      return (_req: any, res: any, next: () => void) => {
        try { assertReady(container) } catch { return res.status(503).json({ code: "GP_RLS_HOOK_NOT_ARMED" }) }
        return next()
      }
    },
    f5(container: Container, app: any) {
      assertReady(container)
      const s = state(container)
      if (s.published) return
      s.published = true
      deps.publish(container, app, s.rejected!)
    },
  }
}
