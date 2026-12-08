import {
  closeSync,
  fstatSync,
  openSync,
  readdirSync,
  readSync,
  statSync,
} from 'node:fs'
import { join, resolve } from 'node:path'
import type { CommandRunner } from './host.ts'
import { isRecord } from './util.ts'

export interface AccountInfo {
  email?: string
  plan?: string
  tierId?: string
}

export interface QuotaBucket {
  id: string
  name: string
  window: string
  remainingFraction?: number
  resetTime: string
}

export interface QuotaGroup {
  name: string
  description: string
  buckets: QuotaBucket[]
}

export interface QuotaSnapshot {
  status: 'ok' | 'error'
  updatedAt: string
  groups: QuotaGroup[]
  error?: string
  account?: AccountInfo
}

const LOG_SCAN_WINDOW = 64 * 1024
const MAX_ROTATED_LOGS = 10
const ROTATED_LOG_RE = /^(?:cli|acp-server)-.+\.log$/
const AUTH_EMAIL_RE =
  /(?:applyAuthResult:\s*email=|OAuth:\s*authenticated successfully as\s+)([^\s,]+)/g
const AUTH_REQUIRED_RE = /Authentication required\b/i
const USAGE_MAX_STDOUT_BYTES = 1024 * 1024
const EMAIL_CACHE_TTL_MS = 10_000

function lastEmailInText(text: string): string | undefined {
  let email: string | undefined
  for (const m of text.matchAll(AUTH_EMAIL_RE)) email = m[1]
  return email
}

function readEmailFromFile(path: string): string | undefined {
  let fd: number | undefined
  try {
    fd = openSync(path, 'r')
    const st = fstatSync(fd)
    if (!st.isFile() || st.size <= 0) return undefined
    const size = Math.min(st.size, LOG_SCAN_WINDOW)
    const buf = Buffer.alloc(size)
    const tailLen = readSync(fd, buf, 0, size, st.size - size)
    const tail = lastEmailInText(buf.toString('utf8', 0, tailLen))
    if (tail) return tail
    if (st.size > LOG_SCAN_WINDOW) {
      const headLen = readSync(fd, buf, 0, LOG_SCAN_WINDOW, 0)
      return lastEmailInText(buf.toString('utf8', 0, headLen))
    }
  } catch {
    // Missing or unreadable logs do not prevent quota checks.
  } finally {
    if (fd !== undefined) closeSync(fd)
  }
  return undefined
}

function collectDirectoryLogs(dir: string): string[] {
  const candidates: { path: string; mtimeMs: number; name: string }[] = []
  const pushFile = (filePath: string, name: string) => {
    const st = statSync(filePath, { throwIfNoEntry: false })
    if (st?.isFile()) candidates.push({ path: resolve(filePath), mtimeMs: st.mtimeMs, name })
  }
  const logDir = join(dir, 'log')
  try {
    const rotated: typeof candidates = []
    for (const name of readdirSync(logDir)) {
      if (!ROTATED_LOG_RE.test(name)) continue
      const filePath = join(logDir, name)
      const st = statSync(filePath, { throwIfNoEntry: false })
      if (st?.isFile()) rotated.push({ path: resolve(filePath), mtimeMs: st.mtimeMs, name })
    }
    rotated.sort((a, b) => b.mtimeMs - a.mtimeMs || b.name.localeCompare(a.name))
    candidates.push(...rotated.slice(0, MAX_ROTATED_LOGS))
  } catch {
    // Missing or unreadable rotated log directory.
  }
  pushFile(join(dir, 'cli.log'), 'cli.log')
  candidates.sort((a, b) => b.mtimeMs - a.mtimeMs || b.name.localeCompare(a.name))
  return candidates.map((c) => c.path)
}

export function readLoggedEmail(paths: readonly string[]): string | undefined {
  const seen = new Set<string>()
  for (const p of paths) {
    const st = statSync(p, { throwIfNoEntry: false })
    if (!st) continue
    const files = st.isDirectory() ? collectDirectoryLogs(p) : st.isFile() ? [resolve(p)] : []
    for (const file of files) {
      if (seen.has(file)) continue
      seen.add(file)
      const email = readEmailFromFile(file)
      if (email) return email
    }
  }
  return undefined
}

function statSignature(path: string): string {
  const st = statSync(path, { bigint: true, throwIfNoEntry: false })
  return st ? `${st.isDirectory() ? 'd' : 'f'}:${st.ino}:${st.mtimeNs}:${st.ctimeNs}:${st.size}` : 'missing'
}

export function createEmailCache(now: () => number): (paths: readonly string[]) => string | undefined {
  let cache: { fingerprint: string; email: string | undefined; atMs: number } | undefined
  return (paths) => {
    const fingerprint = paths
      .flatMap((p) => {
        const sig = statSignature(p)
        return sig.startsWith('d:')
          ? [`${p}=${sig}`, `${p}/cli.log=${statSignature(join(p, 'cli.log'))}`, `${p}/log=${statSignature(join(p, 'log'))}`]
          : [`${p}=${sig}`]
      })
      .join('|')
    const ts = now()
    if (cache && cache.fingerprint === fingerprint && ts - cache.atMs < EMAIL_CACHE_TTL_MS)
      return cache.email
    const email = readLoggedEmail(paths)
    cache = { fingerprint, email, atMs: ts }
    return email
  }
}

export function parseUsage(stdout: string): QuotaGroup[] {
  const parsed: unknown = JSON.parse(stdout)
  const command = isRecord(parsed) ? parsed.command : undefined
  const data = isRecord(command) ? command.data : undefined
  const groups = isRecord(data) ? data.groups : undefined
  if (!Array.isArray(groups)) throw new Error('agy usage returned no quota groups')
  return groups.filter(isRecord).map((group) => ({
    name: String(group.name ?? ''),
    description: String(group.description ?? ''),
    buckets: (Array.isArray(group.buckets) ? group.buckets : []).flatMap((raw) => {
      if (!isRecord(raw) || raw.disabled === true) return []
      const id = String(raw.id ?? '').trim()
      const window = String(raw.window ?? '').trim()
      if (!id || !window) return []
      return [
        {
          id,
          name: String(raw.name ?? ''),
          window,
          remainingFraction:
            typeof raw.remaining_fraction === 'number' && Number.isFinite(raw.remaining_fraction)
              ? raw.remaining_fraction
              : undefined,
          resetTime: String(raw.reset_time ?? ''),
        },
      ]
    }),
  }))
}

export function clampFraction(value: number | undefined): number | undefined {
  return typeof value === 'number' && Number.isFinite(value)
    ? Math.max(0, Math.min(1, value))
    : undefined
}

export class QuotaReader {
  private cached: QuotaSnapshot | undefined
  // Monotonic performance.now() starts near 0; -Infinity ensures cold cache is never fresh.
  private cachedAtMs = -Infinity
  private inflight: Promise<QuotaSnapshot> | undefined
  private readonly binary: () => string
  private readonly run: CommandRunner
  private readonly ttlMs: number
  private readonly now: () => number

  constructor(
    binary: () => string,
    run: CommandRunner,
    ttlMs: number,
    now: () => number = () => performance.now(),
  ) {
    this.binary = binary
    this.run = run
    this.ttlMs = ttlMs
    this.now = now
  }

  private isFresh(): boolean {
    return this.cached !== undefined && this.now() - this.cachedAtMs < this.ttlMs
  }

  peek(): QuotaSnapshot | undefined {
    return this.isFresh() && this.cached!.status === 'ok' ? this.cached : undefined
  }

  async read(force = false): Promise<QuotaSnapshot> {
    if (!force && this.isFresh()) return this.cached!
    this.inflight ??= this.fetch().finally(() => {
      this.inflight = undefined
    })
    return this.inflight
  }

  private async fetch(): Promise<QuotaSnapshot> {
    let snapshot: QuotaSnapshot
    try {
      const result = await this.run(
        [this.binary(), 'usage', '--output-format', 'json'],
        45_000,
        { maxStdoutBytes: USAGE_MAX_STDOUT_BYTES, abortOnStderr: AUTH_REQUIRED_RE },
      )
      if (result.abortedBy === 'stderr' || AUTH_REQUIRED_RE.test(result.stderr)) {
        throw new Error(
          'Antigravity requires sign-in: run `agy` once in a terminal or `agy acp --login` for headless/SSH setups (Authentication required)',
        )
      }
      if (result.abortedBy === 'maxStdout')
        throw new Error(`agy usage stdout exceeded ${USAGE_MAX_STDOUT_BYTES} bytes`)
      if (result.code !== 0) {
        throw new Error(
          `agy usage failed (exit ${result.code}): ${result.stderr.trim() || result.stdout.trim()}`,
        )
      }
      snapshot = {
        status: 'ok',
        updatedAt: new Date().toISOString(),
        groups: parseUsage(result.stdout),
      }
    } catch (error) {
      snapshot = {
        status: 'error',
        updatedAt: new Date().toISOString(),
        groups: this.cached?.groups ?? [],
        error: error instanceof Error ? error.message : String(error),
      }
    }
    this.cached = snapshot
    this.cachedAtMs = this.now()
    return snapshot
  }
}
