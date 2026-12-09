import { closeSync, fstatSync, openSync, readdirSync, readSync, statSync } from 'node:fs'
import { join, resolve } from 'node:path'
import type { CommandRunner } from './host.ts'
import { asEffort, EFFORT_PATTERN, isRecord, SIGN_IN_HINT, type Effort } from './util.ts'

export interface AccountInfo { email?: string; plan?: string; tierId?: string }
export interface QuotaBucket { id: string; name: string; window: string; remainingFraction?: number; resetTime: string }
export interface QuotaGroup { name: string; description: string; buckets: QuotaBucket[] }
export interface QuotaSnapshot {
  status: 'ok' | 'error'
  updatedAt: string
  groups: QuotaGroup[]
  error?: string
  account?: AccountInfo
}
export interface QuotaModelRef { readonly id: string; readonly name?: string }

export const EXPLICIT_MEMBERS_PREFIX = /^\s*models within this group:\s*/i

const LOG_SCAN_WINDOW = 64 * 1024
const MAX_ROTATED_LOGS = 10
const ROTATED_LOG_RE = /^(?:cli|acp-server)-.+\.log$/
const AUTH_EMAIL_RE = /(?:applyAuthResult:\s*email=|OAuth:\s*authenticated successfully as\s+)([^\s,]+)/g
const AUTH_REQUIRED_RE = /Authentication required\b/i
const USAGE_MAX_STDOUT_BYTES = 1024 * 1024
const EMAIL_CACHE_TTL_MS = 10_000

const CLAUSE_SPLIT = /[,;\n/|&+]+|\b(?:and|or)\b/i
const ID_DATE_SUFFIX = /[-_](?:20\d{2}[-_]\d{2}[-_]\d{2}|20\d{6})$/i
const ID_QUAL_SUFFIX = new RegExp(`[-_](?:(${EFFORT_PATTERN})(?:[-_]effort)?|thinking)$`, 'i')
const GROUP_QUAL_SUFFIX = new RegExp(
  `\\s*\\((${EFFORT_PATTERN}|thinking)\\)(?=\\s*(?:models?|groups?)?[\\s.!?)]*$)`,
  'i',
)
const SPECIFIER = /^\d+(?:\.\d+)*b?$/
const VENDOR_TOKENS = new Set(['google', 'anthropic', 'openai'])
const FAMILY_TOKENS = new Set(['gemini', 'claude', 'gpt'])
const GROUP_NOISE = new Set(['model', 'models', 'group', 'groups'])
const GENERIC_TOKENS = new Set([
  ...VENDOR_TOKENS,
  ...FAMILY_TOKENS,
  ...GROUP_NOISE,
  'all',
  'other',
  'default',
  'general',
])

interface Phrase {
  readonly tokens: readonly string[]
  readonly words: readonly string[]
  readonly specs: readonly string[]
  readonly effort: Effort | undefined
  readonly canonical: string
}

function readEmailFromFile(path: string): string | undefined {
  let fd: number | undefined
  try {
    fd = openSync(path, 'r')
    const st = fstatSync(fd)
    if (!st.isFile() || st.size <= 0) return undefined
    const size = Math.min(st.size, LOG_SCAN_WINDOW)
    const buf = Buffer.alloc(size)
    for (const offset of st.size > LOG_SCAN_WINDOW ? [st.size - size, 0] : [0]) {
      const text = buf.toString('utf8', 0, readSync(fd, buf, 0, size, offset))
      let email: string | undefined
      for (const m of text.matchAll(AUTH_EMAIL_RE)) email = m[1]
      if (email) return email
    }
  } catch { /* missing or unreadable logs do not prevent quota checks */ } finally {
    if (fd !== undefined) closeSync(fd)
  }
  return undefined
}

function collectDirectoryLogs(dir: string): string[] {
  type Entry = { path: string; mtimeMs: number; name: string }
  const byNewest = (a: Entry, b: Entry) => b.mtimeMs - a.mtimeMs || b.name.localeCompare(a.name)
  const fileEntry = (filePath: string, name: string): Entry | undefined => {
    const st = statSync(filePath, { throwIfNoEntry: false })
    return st?.isFile() ? { path: resolve(filePath), mtimeMs: st.mtimeMs, name } : undefined
  }
  const candidates: Entry[] = []
  try {
    candidates.push(
      ...readdirSync(join(dir, 'log'))
        .filter((n) => ROTATED_LOG_RE.test(n))
        .map((n) => fileEntry(join(dir, 'log', n), n))
        .filter((e): e is Entry => e !== undefined)
        .sort(byNewest)
        .slice(0, MAX_ROTATED_LOGS),
    )
  } catch { /* missing or unreadable rotated log directory */ }
  const cli = fileEntry(join(dir, 'cli.log'), 'cli.log')
  if (cli) candidates.push(cli)
  return candidates.sort(byNewest).map((c) => c.path)
}

export function readLoggedEmail(paths: readonly string[]): string | undefined {
  const seen = new Set<string>()
  for (const p of paths) {
    const st = statSync(p, { throwIfNoEntry: false })
    if (!st) continue
    for (const file of st.isDirectory() ? collectDirectoryLogs(p) : st.isFile() ? [resolve(p)] : []) {
      if (seen.has(file)) continue
      seen.add(file)
      const email = readEmailFromFile(file)
      if (email) return email
    }
  }
  return undefined
}

export function createEmailCache(now: () => number): (paths: readonly string[]) => string | undefined {
  const sig = (p: string) => {
    const st = statSync(p, { bigint: true, throwIfNoEntry: false })
    return st ? `${st.isDirectory() ? 'd' : 'f'}:${st.ino}:${st.mtimeNs}:${st.ctimeNs}:${st.size}` : 'missing'
  }
  let cache: { fingerprint: string; email: string | undefined; atMs: number } | undefined
  return (paths) => {
    const fingerprint = paths
      .flatMap((p) => {
        const s = sig(p)
        return s.startsWith('d:')
          ? [`${p}=${s}`, `${p}/cli.log=${sig(join(p, 'cli.log'))}`, `${p}/log=${sig(join(p, 'log'))}`]
          : [`${p}=${s}`]
      })
      .join('|')
    const ts = now()
    if (cache && cache.fingerprint === fingerprint && ts - cache.atMs < EMAIL_CACHE_TTL_MS) return cache.email
    return (cache = { fingerprint, email: readLoggedEmail(paths), atMs: ts }).email
  }
}

export function parseUsage(stdout: string): QuotaGroup[] {
  const parsed: unknown = JSON.parse(stdout)
  const data =
    isRecord(parsed) && isRecord(parsed.command) && isRecord(parsed.command.data) ? parsed.command.data : undefined
  if (!Array.isArray(data?.groups)) throw new Error('agy usage returned no quota groups')
  return data.groups.filter(isRecord).map((group) => ({
    name: String(group.name ?? ''),
    description: String(group.description ?? ''),
    buckets: (Array.isArray(group.buckets) ? group.buckets : []).flatMap((raw) => {
      if (!isRecord(raw) || raw.disabled === true) return []
      const id = String(raw.id ?? '').trim()
      const window = String(raw.window ?? '').trim()
      if (!id || !window) return []
      const rf = raw.remaining_fraction
      return [{
        id,
        name: String(raw.name ?? ''),
        window,
        remainingFraction: typeof rf === 'number' && Number.isFinite(rf) ? rf : undefined,
        resetTime: String(raw.reset_time ?? ''),
      }]
    }),
  }))
}

export const clampFraction = (value: number | undefined): number | undefined =>
  typeof value === 'number' && Number.isFinite(value) ? Math.max(0, Math.min(1, value)) : undefined

export class QuotaReader {
  private cached: QuotaSnapshot | undefined
  // Monotonic performance.now() starts near 0; -Infinity ensures cold cache is never fresh.
  private cachedAtMs = -Infinity
  private inflight: Promise<QuotaSnapshot> | undefined
  private readonly binary: () => string
  private readonly run: CommandRunner
  private readonly ttlMs: number
  private readonly now: () => number

  constructor(binary: () => string, run: CommandRunner, ttlMs: number, now: () => number = () => performance.now()) {
    this.binary = binary
    this.run = run
    this.ttlMs = ttlMs
    this.now = now
  }

  private isFresh = (): boolean => this.cached !== undefined && this.now() - this.cachedAtMs < this.ttlMs
  peek = (): QuotaSnapshot | undefined => (this.isFresh() && this.cached!.status === 'ok' ? this.cached : undefined)

  async read(force = false): Promise<QuotaSnapshot> {
    if (!force && this.isFresh()) return this.cached!
    return (this.inflight ??= this.fetch().finally(() => { this.inflight = undefined }))
  }

  private async fetch(): Promise<QuotaSnapshot> {
    let snapshot: QuotaSnapshot
    try {
      const res = await this.run([this.binary(), 'usage', '--output-format', 'json'], 45_000, {
        maxStdoutBytes: USAGE_MAX_STDOUT_BYTES,
        abortOnStderr: AUTH_REQUIRED_RE,
      })
      if (res.abortedBy === 'stderr' || AUTH_REQUIRED_RE.test(res.stderr)) {
        throw new Error(`${SIGN_IN_HINT} (Authentication required)`)
      }
      if (res.abortedBy === 'maxStdout') throw new Error(`agy usage stdout exceeded ${USAGE_MAX_STDOUT_BYTES} bytes`)
      if (res.code !== 0) {
        throw new Error(`agy usage failed (exit ${res.code}): ${res.stderr.trim() || res.stdout.trim()}`)
      }
      snapshot = { status: 'ok', updatedAt: new Date().toISOString(), groups: parseUsage(res.stdout) }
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

const normalizeTokens = (text: string): string[] =>
  text
    .toLowerCase()
    .replace(/(?<=\d)-(?=\d{1,2}(?![a-z0-9.]))/g, '.')
    .match(/[a-z0-9]+(?:\.[0-9]+)*(?:b(?![a-z0-9]))?/g) ?? []

function parseClause(raw: string, stripNoise = false): Phrase {
  let text = raw.trim().replace(/[.!?]+$/, '')
  let effort: Effort | undefined
  while (text.length > 0) {
    const noDate = text.replace(ID_DATE_SUFFIX, '')
    if (noDate !== text) { text = noDate; continue }
    const gq = GROUP_QUAL_SUFFIX.exec(text)
    if (gq) {
      effort = asEffort(gq[1]!.toLowerCase()) ?? effort
      text = text.slice(0, gq.index) + text.slice(gq.index + gq[0].length)
      continue
    }
    const iq = ID_QUAL_SUFFIX.exec(text)
    if (iq) { effort = asEffort(iq[1]?.toLowerCase()) ?? effort; text = text.slice(0, iq.index); continue }
    break
  }
  const base = normalizeTokens(text)
  const fallback = base.length === 0
  const tokens = [...(fallback ? normalizeTokens(raw) : base)]
  while (tokens.length >= 2 && VENDOR_TOKENS.has(tokens[0]!)) tokens.shift()
  const nonNoise = stripNoise ? tokens.filter((t) => !GROUP_NOISE.has(t)) : tokens
  const cleaned = nonNoise.length >= 2 ? nonNoise : tokens
  const words = cleaned.filter((t) => !SPECIFIER.test(t))
  const specs = cleaned.filter((t) => SPECIFIER.test(t))
  return {
    tokens: cleaned,
    words,
    specs,
    effort: fallback ? undefined : effort,
    canonical: `${words.join(' ')}|${specs.join(' ')}`,
  }
}

function isBroaderVariant(g: Phrase, m: Phrase): boolean {
  if (g.tokens.length < 2 || !g.tokens[0] || g.tokens[0] !== m.tokens[0]) return false
  if (g.words.length >= 2 && g.specs.length === 0) return g.words.join(' ') === m.words.join(' ')
  const modelVersions = m.specs.filter((s) => !s.endsWith('b'))
  return (
    g.words.length === 1 &&
    g.specs.length === 1 &&
    !g.specs[0]!.endsWith('b') &&
    modelVersions.length === 1 &&
    modelVersions[0] === g.specs[0]
  )
}

function selectQuotaGroups(snapshot: QuotaSnapshot, model?: QuotaModelRef): QuotaGroup[] {
  if (!model) return []
  const raw = [parseClause(model.id), ...(model.name ? [parseClause(model.name)] : [])]
    .filter((p) => p.tokens.length > 0)
  if (raw.length === 0) return []
  const effort = raw.find((c) => c.effort)?.effort
  const candidates = raw.map((c) => ({ ...c, effort }))

  const indexed = snapshot.groups.map((group) => {
    const explicit = EXPLICIT_MEMBERS_PREFIX.test(group.description)
    const text = explicit ? group.description.replace(EXPLICIT_MEMBERS_PREFIX, '') : group.name
    const genericFamilies = new Set<string>()
    const phrases: Phrase[] = []
    for (const part of text.split(CLAUSE_SPLIT)) {
      const toks = normalizeTokens(part)
      if (!explicit && toks.length > 0 && toks.every((t) => GENERIC_TOKENS.has(t))) {
        for (const t of toks) if (FAMILY_TOKENS.has(t)) genericFamilies.add(t)
        continue
      }
      const phrase = parseClause(part, true)
      if (phrase.tokens.length > 0) phrases.push(phrase)
    }
    return { group, explicit, phrases, genericFamilies }
  })

  const matches = (
    phrases: readonly Phrase[],
    rel: (g: Phrase, m: Phrase) => boolean,
    qual: (g: Phrase, m: Phrase) => boolean,
  ) => phrases.some((p) => candidates.some((c) => qual(p, c) && rel(p, c)))
  const isExact = (g: Phrase, m: Phrase) => g.canonical === m.canonical

  // Fail closed when a matching pool is effort-capped and the model ref carries no effort.
  const omitted = (g: Phrase, m: Phrase) => g.effort !== undefined && m.effort === undefined
  if (indexed.some((e) => matches(e.phrases, isExact, omitted) || matches(e.phrases, isBroaderVariant, omitted))) {
    return []
  }

  const effortOk = (g: Phrase, m: Phrase) => g.effort === undefined || g.effort === m.effort
  const authoritative: QuotaGroup[] = []
  const variantOnly: QuotaGroup[] = []
  for (const e of indexed) {
    const exact = matches(e.phrases, isExact, effortOk)
    const variant = matches(e.phrases, isBroaderVariant, effortOk)
    if (exact || (e.explicit && variant)) authoritative.push(e.group)
    else if (variant) variantOnly.push(e.group)
  }
  if (authoritative.length > 0) return variantOnly.length === 1 ? [...authoritative, variantOnly[0]!] : authoritative
  if (variantOnly.length > 0) return variantOnly.length === 1 ? variantOnly : []

  const family = [model.id, model.name]
    .map((t) => (t ? normalizeTokens(t).find((tok) => !VENDOR_TOKENS.has(tok)) : undefined))
    .find((tok) => tok !== undefined && FAMILY_TOKENS.has(tok))
  if (!family) return []
  const generic = indexed.filter((e) => !e.explicit && e.genericFamilies.has(family))
  return generic.length === 1 ? [generic[0]!.group] : []
}

export function quotaForModel(
  snapshot: QuotaSnapshot,
  model?: QuotaModelRef,
): { group: QuotaGroup; bucket: QuotaBucket; fraction: number } | undefined {
  if (snapshot.status !== 'ok') return undefined
  let lowest: ReturnType<typeof quotaForModel>
  for (const group of selectQuotaGroups(snapshot, model)) {
    for (const bucket of group.buckets) {
      const fraction = clampFraction(bucket.remainingFraction)
      if (fraction !== undefined && (!lowest || fraction < lowest.fraction)) lowest = { group, bucket, fraction }
    }
  }
  return lowest
}
