import { isRlsPoolHookInstalled } from "../rls-pool-hook"

// Zadania loaderów należą do konkretnej puli/cyklu bootu, również w runnerze.
const tasks = new WeakMap<object, Array<() => Promise<void>>>()
type HookPool = NonNullable<Parameters<typeof isRlsPoolHookInstalled>[0]>
export function registerPostHookTask(db: HookPool, task: () => Promise<void>): void {
  if (!db?.client) throw new Error("GP_RLS_CONNECTION_SOURCE_UNAVAILABLE")
  const pending = tasks.get(db.client) ?? []
  pending.push(task)
  tasks.set(db.client, pending)
}

export async function runPostHookTasks(db: HookPool): Promise<void> {
  if (!db?.client || !isRlsPoolHookInstalled(db)) throw new Error("GP_RLS_HOOK_NOT_ARMED")
  const pending = tasks.get(db.client) ?? []
  tasks.delete(db.client)
  for (const task of pending) await task()
}
