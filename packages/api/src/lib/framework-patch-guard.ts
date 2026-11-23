/**
 * framework-patch-guard.ts
 *
 * v1.17.0 Story 2.2 (FR-1a, ADR-251 Decyzja pkt 3): strażnik łatki
 * `@medusajs/framework@2.14.2` w obu kierunkach.
 *
 *  - brak znacznika `ApiLoader.__gpStoreKeyContextPatch` -> odmowa startu
 *    `GP_FRAMEWORK_PATCH_MISSING` (KU-52.3, także start z `.medusa/server`);
 *  - łatka bez zarejestrowanego haka -> sama łatka odmawia w `load()`
 *    (`GP_STORE_KEY_HOOK_NOT_REGISTERED`, KU-52.2);
 *  - rejestracja innego symbolu haka -> `GP_STORE_KEY_HOOK_CONFLICT` (KU-52.6);
 *  - ponowna rejestracja tego samego symbolu (HMR) -> bez błędu.
 *
 * `ApiLoader` jest rozwiązywany z tej samej ścieżki, z której ładuje go
 * `@medusajs/medusa` (`require.resolve` z `@medusajs/medusa`, Audit ADR-251).
 */

export const GP_FRAMEWORK_PATCH_MARKER_FIELD = "__gpStoreKeyContextPatch"
export const GP_FRAMEWORK_PATCH_HOOK_FIELD = "__gpStoreKeyContextHook"
export const GP_FRAMEWORK_PATCH_VERSION = "gp-store-key-context@1"

export type FrameworkPatchGuardCode =
  | "GP_FRAMEWORK_PATCH_MISSING"
  | "GP_STORE_KEY_HOOK_CONFLICT"
  | "GP_STORE_KEY_HOOK_INVALID"

export class FrameworkPatchGuardError extends Error {
  readonly code: FrameworkPatchGuardCode

  constructor(code: FrameworkPatchGuardCode, message: string) {
    super(`${code}: ${message}`)
    this.code = code
    this.name = "FrameworkPatchGuardError"
  }
}

export type PatchedApiLoaderLike = Record<string, unknown>
export type StoreKeyHook = (core: (...args: any[]) => unknown) => unknown

export type RegistrationResult = "registered" | "already-registered"

export function registerStoreKeyMarketContextHook(
  apiLoader: PatchedApiLoaderLike | null | undefined,
  hook: StoreKeyHook,
): RegistrationResult {
  if (typeof hook !== "function") {
    throw new FrameworkPatchGuardError("GP_STORE_KEY_HOOK_INVALID", "hook is not a function")
  }
  const marker = apiLoader?.[GP_FRAMEWORK_PATCH_MARKER_FIELD]
  if (!apiLoader || marker !== GP_FRAMEWORK_PATCH_VERSION) {
    throw new FrameworkPatchGuardError(
      "GP_FRAMEWORK_PATCH_MISSING",
      `ApiLoader.${GP_FRAMEWORK_PATCH_MARKER_FIELD} is ${JSON.stringify(marker ?? null)}, expected ` +
        `${JSON.stringify(GP_FRAMEWORK_PATCH_VERSION)} — @medusajs/framework@2.14.2 is not patched ` +
        "(patches/@medusajs__framework@2.14.2.patch, ADR-251); refusing to start",
    )
  }
  const existing = apiLoader[GP_FRAMEWORK_PATCH_HOOK_FIELD]
  if (existing === hook) {
    return "already-registered"
  }
  if (existing !== undefined && existing !== null) {
    throw new FrameworkPatchGuardError(
      "GP_STORE_KEY_HOOK_CONFLICT",
      "a different store key market context hook is already registered on ApiLoader",
    )
  }
  apiLoader[GP_FRAMEWORK_PATCH_HOOK_FIELD] = hook
  return "registered"
}

/** Resolves the `ApiLoader` class the way `@medusajs/medusa` loads it. */
export function resolveMedusaApiLoader(
  requireFn: NodeRequire = require,
): PatchedApiLoaderLike | null {
  const medusaEntry = requireFn.resolve("@medusajs/medusa")
  const httpPath = requireFn.resolve("@medusajs/framework/http", { paths: [medusaEntry] })
  const mod = requireFn(httpPath) as { ApiLoader?: PatchedApiLoaderLike }
  return mod.ApiLoader ?? null
}
