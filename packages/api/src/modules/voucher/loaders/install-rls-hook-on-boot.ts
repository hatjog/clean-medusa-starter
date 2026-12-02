/**
 * voucher/loaders/install-rls-hook-on-boot.ts
 *
 * v1.17.0 Story 3.7 (FR-2 T0, AD-53, ADR-251 Decision pkt 6-7, ADR-253 pkt 4,
 * DW-15-382): the RLS pool hook is installed on PROCESS BOOT, never by the
 * first `/store/*` request.
 *
 * Seat (ADR-251 Audit 2026-11-23, probe S-1): a GP module loader executed by
 * `MedusaAppLoader` before `ApiLoader.load()` and in `exec` / `worker`. The
 * installer itself is phase F4 of the ADR-276 boot phases
 * (`lib/boot/core-boot-phases.ts`): `registerCoreBootPhases` (called by the
 * preceding loader `register-store-key-market-context-hook`) hands F2-F5 to
 * the patched Medusa loader, which awaits F4 -> `ensureRlsPoolHook` before the
 * HTTP guard and before the first request, job or subscriber.
 *
 * This loader is the boot contract of that seat, evaluated per process mode
 * detected EXPLICITLY from argv (closed table `lib/boot/process-mode-table.ts`):
 * - installing mode (`start`, `develop`, `exec`, `medusaIntegrationTestRunner`,
 *   `worker`): the boot installer must be armed, otherwise the process refuses
 *   to start (`GP_RLS_HOOK_BOOT_INSTALLER_MISSING`) — there is no path on which
 *   the process serves without RLS;
 * - migration mode (`db:migrate`, `db:migrate:scripts`, `db:sync-links`,
 *   `user`, `seed`): the hook is not installed; an installed hook is a failure
 *   (KU-79.5).
 *
 * The lazy calls in the request middlewares stay as idempotent no-ops after
 * boot (`installRlsPoolHook` is idempotent per pool).
 */

import { ContainerRegistrationKeys } from "@medusajs/framework/utils"

import { isRlsPoolHookInstalled } from "../../../lib/rls-pool-hook"
import {
  assertHookInstallAllowed,
  resolveProcessMode,
  type ProcessMode,
} from "../../../lib/boot/process-mode-table"
import { isCoreBootPhasesRegistered } from "../../../lib/boot/register-core-boot-phases"

export const RLS_HOOK_BOOT_INSTALLER_MISSING = "GP_RLS_HOOK_BOOT_INSTALLER_MISSING"

export type RlsHookBootDecision = {
  mode: ProcessMode | "registered"
  installsHook: boolean
}

type LoaderArgs = { container?: { resolve: (key: string) => unknown } }

/** Medusa test runner scripts of this workspace (same declaration as S-1). */
function integrationTestRunner(env: Record<string, string | undefined>): boolean {
  return ["integration:http", "integration:modules"].includes(env.TEST_TYPE ?? "")
}

export default async function installRlsHookOnBootLoader(
  args?: LoaderArgs | Record<string, unknown>,
): Promise<RlsHookBootDecision> {
  // F2-F5 registered for this process: F4 installs the hook before the first request.
  if (isCoreBootPhasesRegistered()) return { mode: "registered", installsHook: true }
  const decision = resolveProcessMode(process.argv, {
    env: process.env,
    integrationTestRunner: integrationTestRunner(process.env),
  })
  if (decision.installsHook) {
    throw new Error(
      `${RLS_HOOK_BOOT_INSTALLER_MISSING}: process mode ${decision.mode} installs the RLS pool hook on boot, ` +
        "but the boot installer (ADR-276 F4) is not registered (Story 3.7, ADR-251 pkt 7)",
    )
  }
  const container =
    (args as LoaderArgs | undefined)?.container ??
    (args as LoaderArgs["container"] | undefined)
  const db =
    container && typeof (container as { resolve?: unknown }).resolve === "function"
      ? (container as { resolve: (key: string) => unknown }).resolve(ContainerRegistrationKeys.PG_CONNECTION)
      : undefined
  assertHookInstallAllowed(decision.mode, isRlsPoolHookInstalled(db as never))
  return decision
}
