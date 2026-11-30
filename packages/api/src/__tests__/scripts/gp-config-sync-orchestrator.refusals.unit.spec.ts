/**
 * Story 1.5 (v1.17.0, FR-32, AD-75) — KU-75.3: sync bez rynku/instancji odmawia
 * NAZWANYM błędem zamiast celować w `gp-dev/bonbeauty`; orkiestrator nie gubi
 * odmów katalogu statusów sprzedawcy (`vendor_status_rejections`).
 */
import {
  applyVendorStatusRejectionsVerdict,
  parseOrchestratorArgs,
} from '../../scripts/gp-config-sync-orchestrator'
import { parseArgs as parsePaymentsArgs } from '../../scripts/gp-config-sync-payments'
import { parseMarketRuntimeSyncArgs } from '../../scripts/gp-config-sync-market-runtime'
import {
  SYNC_TARGET_MISSING,
  SyncTargetMissingError,
  requireSyncTarget,
} from '../../scripts/gp-config-sync-target'

const KEYS = ['GP_INSTANCE_ID', 'GP_MARKET_ID', 'GP_CONFIG_ROOT'] as const
const previous: Record<string, string | undefined> = {}

beforeEach(() => {
  for (const key of KEYS) previous[key] = process.env[key]
  delete process.env.GP_INSTANCE_ID
  delete process.env.GP_MARKET_ID
  process.env.GP_CONFIG_ROOT = '/tmp/gp-config-root-fixture'
})

afterEach(() => {
  for (const key of KEYS) {
    if (previous[key] === undefined) delete process.env[key]
    else process.env[key] = previous[key]
  }
})

describe('KU-75.3 — brak celu syncu = nazwana odmowa, nie domyślka', () => {
  it('orkiestrator bez argv i env odmawia GP_SYNC_TARGET_MISSING [instance, market]', () => {
    let caught: unknown
    try {
      parseOrchestratorArgs([])
    } catch (error) {
      caught = error
    }
    expect(caught).toBeInstanceOf(SyncTargetMissingError)
    expect((caught as SyncTargetMissingError).code).toBe(SYNC_TARGET_MISSING)
    expect((caught as SyncTargetMissingError).missing).toEqual(['instance'])
  })

  it('orkiestrator z instancją, bez rynku — odmowa [market], nie bonbeauty', () => {
    expect(() => parseOrchestratorArgs(['gp-test'])).toThrow(/GP_SYNC_TARGET_MISSING.*market/)
  })

  it('etapy (payments, market-runtime) też odmawiają bez celu', () => {
    expect(() => parsePaymentsArgs([])).toThrow(SyncTargetMissingError)
    expect(() => parseMarketRuntimeSyncArgs([])).toThrow(SyncTargetMissingError)
  })

  it('requireSyncTarget zgłasza oba braki naraz', () => {
    expect(() => requireSyncTarget('stage-x', [], {})).toThrow(/\[instance, market\]/)
  })

  it('jawny cel z argv albo z env przechodzi bez zmian', () => {
    expect(parseOrchestratorArgs(['gp-test', 'testmarketb'])).toMatchObject({
      instanceId: 'gp-test',
      marketId: 'testmarketb',
    })
    process.env.GP_INSTANCE_ID = 'gp-test'
    process.env.GP_MARKET_ID = 'bonbeauty'
    expect(parseOrchestratorArgs([])).toMatchObject({ instanceId: 'gp-test', marketId: 'bonbeauty' })
  })
})

describe('AD-75 — orkiestrator nie gubi odmów katalogu statusów sprzedawcy', () => {
  it('odmowy trafiają do raportu, warningów i zdejmują ok', () => {
    const summary = { ok: true, warnings: [] as string[] } as {
      ok: boolean
      warnings: string[]
      vendor_status_rejections?: unknown[]
    }
    applyVendorStatusRejectionsVerdict(summary as never, [
      { vendor_id: 'salon-x', status: 'suspnded', reason: 'VENDOR_STATUS_UNRECOGNIZED' } as never,
    ])
    expect(summary.ok).toBe(false)
    expect(summary.vendor_status_rejections).toHaveLength(1)
    expect(summary.warnings.join('\n')).toMatch(/salon-x.*suspnded.*ODRZUCONY/)
  })

  it('brak odmów: ok bez zmian, pusta lista w raporcie', () => {
    const summary = { ok: true, warnings: [] as string[] } as never as {
      ok: boolean
      warnings: string[]
      vendor_status_rejections?: unknown[]
    }
    applyVendorStatusRejectionsVerdict(summary as never, [])
    expect(summary.ok).toBe(true)
    expect(summary.vendor_status_rejections).toEqual([])
    expect(summary.warnings).toEqual([])
  })
})
