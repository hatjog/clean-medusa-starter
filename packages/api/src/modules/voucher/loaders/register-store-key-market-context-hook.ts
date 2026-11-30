/**
 * voucher/loaders/register-store-key-market-context-hook.ts
 *
 * v1.17.0 Story 2.2 (FR-1a, ADR-251 Decyzja pkt 3 i 6, wpis Audit 2026-11-23):
 * siedziba rejestracji haka kontekstu rynku `/store/*` — loader modułu GP
 * wykonywany przez `MedusaAppLoader` PRZED `ApiLoader.load()` (sonda S-1).
 *
 * Brak znacznika łatki -> proces odmawia startu (`GP_FRAMEWORK_PATCH_MISSING`).
 * Ten loader NIE instaluje hooka RLS (instalacja na boocie to osobna story FR-2,
 * ADR-251 Decyzja pkt 7).
 */

import {
  registerStoreKeyMarketContextHook,
  resolveMedusaApiLoader,
} from "../../../lib/framework-patch-guard"
import { storeKeyMarketContextHook } from "../../../lib/store-key-market-context-hook"

import { registerCoreBootPhases } from "../../../lib/boot/register-core-boot-phases"
import { marketContextCache } from "../../../loaders/market-context-cache"

export default async function registerStoreKeyMarketContextHookLoader(): Promise<void> {
  registerStoreKeyMarketContextHook(resolveMedusaApiLoader(), storeKeyMarketContextHook)
  registerCoreBootPhases(container => marketContextCache.ensureLoaded(container))
}
