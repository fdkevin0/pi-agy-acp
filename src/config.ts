import { mkdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { atomicWriteFile, isRecord } from './util.ts'

export const VERSION: string = JSON.parse(
  readFileSync(new URL('../package.json', import.meta.url), 'utf8'),
).version

export const EFFORTS = ['low', 'medium', 'high', 'xhigh', 'max'] as const
export type Effort = (typeof EFFORTS)[number]

const QUOTA_DISPLAY_MODES = ['used', 'remaining'] as const
export type QuotaDisplay = (typeof QUOTA_DISPLAY_MODES)[number]
export const DEFAULT_QUOTA_DISPLAY: QuotaDisplay = 'used'

export const DEFAULT_CONFIG = {
  provider: 'antigravity-acp',
  displayName: 'Antigravity ACP',
  command: '',
  home: '',
  defaultEffort: 'high' as Effort,
  maxLiveSessions: 16,
  idleSessionTtlMs: 1_800_000,
  parkSettleMs: 250,
  keepAliveMs: 15_000,
  relayAfterMs: 85_000,
  longDecodeContinuations: 3,
  quotaTtlMs: 120_000,
}

export type Config = typeof DEFAULT_CONFIG

export function asEffort(value: string | undefined): Effort | undefined {
  return EFFORTS.includes(value as Effort) ? (value as Effort) : undefined
}

export function asQuotaDisplay(
  value: string | undefined,
): QuotaDisplay | undefined {
  const normalized = value?.trim().toLowerCase()
  return QUOTA_DISPLAY_MODES.includes(normalized as QuotaDisplay)
    ? (normalized as QuotaDisplay)
    : undefined
}

const SETTINGS_FILE = 'settings.json'

export function readJson(path: string): Record<string, unknown> {
  try {
    const parsed: unknown = JSON.parse(readFileSync(path, 'utf8'))
    return isRecord(parsed) ? parsed : {}
  } catch {
    return {}
  }
}

export function readQuotaDisplayPreference(
  home: string,
): QuotaDisplay | undefined {
  const value = readJson(join(home, SETTINGS_FILE)).quotaDisplay
  return typeof value === 'string' ? asQuotaDisplay(value) : undefined
}

export function writeQuotaDisplayPreference(
  home: string,
  quotaDisplay: QuotaDisplay,
): void {
  const path = join(home, SETTINGS_FILE)
  try {
    mkdirSync(home, { recursive: true })
    const existing = readJson(path)
    atomicWriteFile(
      path,
      `${JSON.stringify({ ...existing, quotaDisplay }, null, 2)}\n`,
    )
  } catch {
    // Best-effort preference persistence.
  }
}
