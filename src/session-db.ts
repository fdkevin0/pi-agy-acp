import { rmSync, statSync } from 'node:fs'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import type { LlmErrorCode } from './protocol.ts'

const MAX_VARINT_SHIFT = 63n
const DEFAULT_MAX_META_ROWS = 64

export interface ContextWindowMetadata {
  maxContextTokens?: number
  estimatedTokensUsed?: number
}

export type ResolvedSessionDb =
  | { kind: 'ok'; dbPath: string; stamp: string }
  | { kind: 'missing' }
  | { kind: 'invalid' }

export interface SessionCursors {
  nextMetaIdx: number
  lastStepIdx: number
}

export type HiddenTurnErrorKind =
  | 'quota'
  | 'auth'
  | 'permission_denied'
  | 'context_window'
  | 'invalid_thinking_signature'
  | 'rate_limit'
  | 'transient_not_found'
  | 'model_not_found'
  | 'invalid_request'

export interface HiddenTurnError {
  kind: HiddenTurnErrorKind
  code: Extract<
    LlmErrorCode,
    | 'QUOTA'
    | 'AUTH'
    | 'CONTEXT_WINDOW_EXCEEDED'
    | 'PROVIDER_ERROR'
    | 'RATE_LIMIT'
    | 'SERVER'
    | 'UNKNOWN_MODEL'
    | 'INVALID_REQUEST'
  >
  message: string
  needsRebuild?: boolean
  resetTimestamp?: string
  retryAfterSeconds?: number
}

export interface ReadSessionTurnDataOptions {
  metaFloorIdx: number | null
  turnMetaFloorIdx?: number | null
  lastStepIdx?: number | null
  checkStepsError?: boolean
  ifChangedSince?: string
  maxMetaRows?: number
}

export interface SessionTurnData {
  unchanged?: boolean
  stamp: string
  maxContextTokens?: number
  estimatedTokensUsed?: number
  hiddenError?: HiddenTurnError
}

function isValidSessionId(sessionId: string): boolean {
  return (
    sessionId.length > 0 &&
    !/[^A-Za-z0-9._-]/.test(sessionId) &&
    sessionId !== '.' &&
    !sessionId.includes('..')
  )
}

export function removeArtifacts(
  directory: string,
  names: readonly string[],
): void {
  for (const name of names) {
    try {
      rmSync(join(directory, name), { recursive: true, force: true })
    } catch {
      // Locked or unreadable leftovers can be retried on the next startup.
    }
  }
}

export function removeSessionArtifacts(home: string, sessionId: string): void {
  if (!isValidSessionId(sessionId)) return
  const appData = join(home, 'agy')
  removeArtifacts(join(appData, 'conversations'), [
    `${sessionId}.db`,
    `${sessionId}.db-wal`,
    `${sessionId}.db-shm`,
    `${sessionId}.db-journal`,
  ])
  removeArtifacts(join(appData, 'brain'), [sessionId])
  removeArtifacts(join(appData, 'annotations'), [`${sessionId}.pbtxt`])
}

function readVarint(
  buf: Uint8Array,
  start: number,
): { value: bigint; next: number } | undefined {
  let value = 0n
  let shift = 0n
  let pos = start
  while (pos < buf.length && shift <= MAX_VARINT_SHIFT) {
    const byte = buf[pos++]!
    value |= BigInt(byte & 0x7f) << shift
    if ((byte & 0x80) === 0) return { value, next: pos }
    shift += 7n
  }
  return undefined
}

function walkProto(
  buf: Uint8Array,
  onField: (field: number, wire: number, varint: bigint, bytes?: Uint8Array) => void,
): void {
  let pos = 0
  while (pos < buf.length) {
    const tag = readVarint(buf, pos)
    if (!tag) return
    pos = tag.next
    const field = Number(tag.value >> 3n)
    const wire = Number(tag.value & 7n)
    if (field <= 0) return
    if (wire === 0) {
      const val = readVarint(buf, pos)
      if (!val) return
      pos = val.next
      onField(field, wire, val.value)
    } else if (wire === 2) {
      const len = readVarint(buf, pos)
      const byteLen = len ? Number(len.value) : -1
      if (!len || !Number.isSafeInteger(byteLen) || byteLen < 0 || len.next + byteLen > buf.length)
        return
      const end = len.next + byteLen
      onField(field, wire, 0n, buf.subarray(len.next, end))
      pos = end
    } else if (wire === 1 && pos + 8 <= buf.length) {
      pos += 8
    } else if (wire === 5 && pos + 4 <= buf.length) {
      pos += 4
    } else {
      return
    }
  }
}

/** Decode `gen_metadata.data` along protobuf path `1 (chatModel) -> 9 (chatStart) -> 10 (ctxWindow) -> {1, 4}`. */
export function extractContextWindowMetadata(
  blob: Uint8Array,
): ContextWindowMetadata | undefined {
  if (!(blob instanceof Uint8Array) || blob.length === 0) return undefined
  let result: ContextWindowMetadata | undefined
  const descend = (buf: Uint8Array, path: readonly number[]): void => {
    const [target, ...rest] = path
    if (target === undefined) {
      let maxContextTokens: number | undefined
      let estimatedTokensUsed: number | undefined
      walkProto(buf, (field, wire, val) => {
        if (wire !== 0 || (field !== 1 && field !== 4) || val <= 0n) return
        const num = Number(val)
        if (!Number.isSafeInteger(num)) return
        if (field === 1) estimatedTokensUsed = num
        else maxContextTokens = num
      })
      if (maxContextTokens !== undefined || estimatedTokensUsed !== undefined)
        result = {
          ...(maxContextTokens !== undefined ? { maxContextTokens } : {}),
          ...(estimatedTokensUsed !== undefined ? { estimatedTokensUsed } : {}),
        }
      return
    }
    walkProto(buf, (field, wire, _val, bytes) => {
      if (field === target && wire === 2 && bytes) descend(bytes, rest)
    })
  }
  descend(blob, [1, 9, 10])
  return result
}

export function resolveSessionDbPath(
  home: string,
  sessionId: string,
): ResolvedSessionDb {
  if (!isValidSessionId(sessionId)) return { kind: 'invalid' }
  const dbPath = join(home, 'agy', 'conversations', `${sessionId}.db`)
  try {
    const dbStat = statSync(dbPath, { bigint: true, throwIfNoEntry: false })
    if (!dbStat) return { kind: 'missing' }
    if (!dbStat.isFile()) return { kind: 'invalid' }
    const walStat = statSync(`${dbPath}-wal`, { bigint: true, throwIfNoEntry: false })
    const journalStat = statSync(`${dbPath}-journal`, { bigint: true, throwIfNoEntry: false })
    const stamp = `${dbStat.mtimeNs}:${dbStat.size}|${walStat?.mtimeNs ?? 0n}:${walStat?.size ?? 0n}|${journalStat?.mtimeNs ?? 0n}:${journalStat?.size ?? 0n}`
    return { kind: 'ok', dbPath, stamp }
  } catch {
    return { kind: 'invalid' }
  }
}

const DURATION_FULL_RE = /^(?:(?:\d+(?:\.\d*)?|\.\d+)(?:ns|[\u00b5\u03bc]s|ms|s|m|h))+$/
const DURATION_PART_RE = /(\d+(?:\.\d*)?|\.\d+)(ns|[\u00b5\u03bc]s|ms|s|m|h)/g
const DURATION_UNITS: Record<string, number> = {
  h: 3600,
  m: 60,
  s: 1,
  ms: 1e-3,
  '\u00b5s': 1e-6,
  '\u03bcs': 1e-6,
  ns: 1e-9,
}

export function parseDurationSeconds(raw: string): number | undefined {
  const trimmed = typeof raw === 'string' ? raw.trim() : ''
  if (!trimmed || !DURATION_FULL_RE.test(trimmed)) return undefined
  let total = 0
  for (const [, amount, unit] of trimmed.matchAll(DURATION_PART_RE)) {
    total += Number(amount) * DURATION_UNITS[unit!]!
  }
  return Number.isFinite(total) ? total : undefined
}

function extractPayloadField(payload: string, field: string): string | undefined {
  const match = new RegExp(`(?:"${field}"|\\b${field})\\s*:\\s*(?:"([^"]+)"|([^\\s,}"]+))`).exec(
    payload,
  )
  return match?.[1] ?? match?.[2]
}

const statusCode = (code: number) =>
  `\\b(?:http|status|code)\\s*[:=]?\\s*${code}\\b|\\(code\\s+${code}\\)|"code"\\s*:\\s*${code}`

export const AUTH_RE = new RegExp(
  `authentication required|not logged in|\\bunauthenticated\\b|sign in|${statusCode(401)}`,
  'i',
)
export const PERMISSION_DENIED_RE = new RegExp(
  `${statusCode(403)}|\\bpermission_denied\\b|\\bforbidden\\b`,
  'i',
)
export const CONTEXT_WINDOW_RE =
  /context.*(length|window|limit|overflow|exceeded)|too long|token limit|maximum.*tokens/i
const TIMEOUT_GUARD_RE = /\b(?:timeout|timed out|deadline)\b/i
const HARD_QUOTA_RE =
  /\bquota_exhausted\b|prepaid\s+balance|spend\s+cap|insufficient\s+(?:funds|credits?|balance)|billing\s+(?:limit|exhausted|disabled|required)/i
const SOFT_QUOTA_RE = /quota|\bexceeded your\b|\blimit reached\b/i
const RATE_LIMIT_PHRASE_RE =
  /\brate[\s_-]+limit\b|\btoo many requests\b|\b(?:requests?|tokens?)\s+per\s+(?:minute|second)\b|\b(?:rpm|tpm|qpm|qps)\b/i
const INVALID_THINKING_SIG_RE =
  /\bmessages\.\d+\.content\.\d+(?:\.thinking\.signature: Field required|: Invalid `signature` in `thinking` block)/
const RATE_LIMIT_429_RE = new RegExp(`${statusCode(429)}|\\bresource[\\s_-]?exhausted\\b`, 'i')
const OVERLOAD_RE = /\b(?:overloaded|capacity)\b/i
export const RATE_LIMIT_RE = new RegExp(
  `${RATE_LIMIT_429_RE.source}|\\brate[\\s_-]+limit\\b|\\btoo many requests\\b|${OVERLOAD_RE.source}`,
  'i',
)
const NOT_FOUND_RE = /(?:HTTP\s+404|\(code\s+404\)|"code"\s*:\s*404|\bNOT_FOUND\b)/
export const INVALID_ARGUMENT_RE = new RegExp(
  `${statusCode(400)}|\\binvalid_argument\\b|\\binvalid\\s+(?:image|request|argument)\\b|unable to process input image`,
  'i',
)

export function isExplicitQuotaError(text: string): boolean {
  if (HARD_QUOTA_RE.test(text)) return true
  return (
    SOFT_QUOTA_RE.test(text) &&
    !RATE_LIMIT_PHRASE_RE.test(text) &&
    !CONTEXT_WINDOW_RE.test(text)
  )
}

function extractErrorDetail(payload: string): string | undefined {
  const raw = (extractPayloadField(payload, 'message') ?? payload)
    .replace(/\s+/g, ' ')
    .trim()
  return !raw ? undefined : raw.length > 240 ? `${raw.slice(0, 237)}...` : raw
}

function parseRetryDelay(
  payload: string,
  fields: readonly string[],
): { raw?: string; seconds?: number } {
  for (const field of fields) {
    const raw = extractPayloadField(payload, field)
    if (raw === undefined) continue
    const seconds = parseDurationSeconds(raw)
    if (seconds !== undefined && seconds > 0) return { raw, seconds }
  }
  return {}
}

export function classifyStepErrorPayload(
  payload: string,
  reachedModel: boolean,
): HiddenTurnError | undefined {
  if (typeof payload !== 'string' || payload.length === 0) return undefined

  if (isExplicitQuotaError(payload)) {
    const resetTimestamp = extractPayloadField(payload, 'quotaResetTimeStamp')
    const delay = parseRetryDelay(payload, ['quotaResetDelay', 'retryDelay'])
    const details = [
      resetTimestamp ? `resets at ${resetTimestamp}` : '',
      delay.raw ? `retry in ${delay.raw}` : '',
    ].filter(Boolean)
    return {
      kind: 'quota',
      code: 'QUOTA',
      message: `Antigravity quota exceeded${details.length ? ` (${details.join(', ')})` : ''}`,
      ...(resetTimestamp ? { resetTimestamp } : {}),
      ...(delay.seconds !== undefined ? { retryAfterSeconds: delay.seconds } : {}),
    }
  }
  if (AUTH_RE.test(payload)) {
    return {
      kind: 'auth',
      code: 'AUTH',
      message:
        'Antigravity requires sign-in: run `agy` once in a terminal or `agy acp --login` for headless/SSH setups (401 UNAUTHENTICATED)',
    }
  }
  if (INVALID_THINKING_SIG_RE.test(payload)) {
    return {
      kind: 'invalid_thinking_signature',
      code: 'PROVIDER_ERROR',
      needsRebuild: true,
      message:
        'Antigravity rejected an invalid thinking signature; rebuilding session on the next turn',
    }
  }
  if (!TIMEOUT_GUARD_RE.test(payload) && CONTEXT_WINDOW_RE.test(payload)) {
    const detail = extractErrorDetail(payload)
    return {
      kind: 'context_window',
      code: 'CONTEXT_WINDOW_EXCEEDED',
      message: detail
        ? `Antigravity context window exceeded: ${detail}`
        : 'Antigravity context window exceeded',
    }
  }
  if (RATE_LIMIT_RE.test(payload)) {
    const delay = parseRetryDelay(payload, ['retryDelay'])
    const base = RATE_LIMIT_429_RE.test(payload)
      ? 'Antigravity rate limit exceeded (429 RESOURCE_EXHAUSTED)'
      : OVERLOAD_RE.test(payload)
        ? 'Antigravity model is temporarily overloaded or at capacity'
        : 'Antigravity rate limit exceeded'
    return {
      kind: 'rate_limit',
      code: 'RATE_LIMIT',
      message: `${base}${delay.raw ? ` (retry in ${delay.raw})` : ''}`,
      ...(delay.seconds !== undefined ? { retryAfterSeconds: delay.seconds } : {}),
    }
  }
  if (PERMISSION_DENIED_RE.test(payload)) {
    const detail = extractErrorDetail(payload)
    return {
      kind: 'permission_denied',
      code: 'SERVER',
      message: detail
        ? `Antigravity permission denied (403 PERMISSION_DENIED): ${detail}`
        : 'Antigravity permission denied (403 PERMISSION_DENIED)',
    }
  }
  if (NOT_FOUND_RE.test(payload)) {
    return reachedModel
      ? {
          kind: 'transient_not_found',
          code: 'SERVER',
          message: 'Antigravity upstream stream returned 404 after reaching the model',
        }
      : {
          kind: 'model_not_found',
          code: 'UNKNOWN_MODEL',
          message: 'Antigravity model is unavailable (404 NOT_FOUND)',
        }
  }
  if (INVALID_ARGUMENT_RE.test(payload)) {
    const detail = /Unable to process input image/i.test(payload)
      ? ': Unable to process input image'
      : ''
    return {
      kind: 'invalid_request',
      code: 'INVALID_REQUEST',
      message: `Antigravity rejected the request (400 INVALID_ARGUMENT)${detail}`,
    }
  }
  return undefined
}

function withReadOnlyDb<T>(
  dbPath: string,
  fn: (db: DatabaseSync, tables: Set<string>) => T,
): T | undefined {
  let db: DatabaseSync | undefined
  try {
    db = new DatabaseSync(dbPath, { readOnly: true, timeout: 50 })
    const rows = db
      .prepare(
        "SELECT name FROM sqlite_master WHERE type = 'table' AND name IN ('gen_metadata', 'steps')",
      )
      .all() as Array<{ name?: unknown }>
    const tables = new Set(
      rows.map((r) => r.name).filter((n): n is string => typeof n === 'string'),
    )
    return fn(db, tables)
  } catch {
    return undefined
  } finally {
    db?.close()
  }
}

function readMaxIdx(db: DatabaseSync, table: 'gen_metadata' | 'steps'): number | null | 'invalid' {
  const row = db.prepare(`SELECT MAX(idx) AS maxIdx FROM ${table}`).get() as
    | { maxIdx?: unknown }
    | undefined
  if (row?.maxIdx === null || row?.maxIdx === undefined) return null
  return typeof row.maxIdx === 'number' && Number.isSafeInteger(row.maxIdx)
    ? row.maxIdx
    : 'invalid'
}

export function readSessionCursors(
  home: string,
  sessionId: string,
): SessionCursors | null {
  const resolved = resolveSessionDbPath(home, sessionId)
  if (resolved.kind === 'missing') return { nextMetaIdx: 0, lastStepIdx: -1 }
  if (resolved.kind === 'invalid') return null
  return (
    withReadOnlyDb(resolved.dbPath, (db, tables) => {
      let nextMetaIdx = 0
      if (tables.has('gen_metadata')) {
        const max = readMaxIdx(db, 'gen_metadata')
        if (max === 'invalid') return null
        if (max !== null) {
          if (!Number.isSafeInteger(max + 1)) return null
          nextMetaIdx = Math.max(0, max + 1)
        }
      }
      let lastStepIdx = -1
      if (tables.has('steps')) {
        const max = readMaxIdx(db, 'steps')
        if (max === 'invalid') return null
        if (max !== null) lastStepIdx = max
      }
      return { nextMetaIdx, lastStepIdx }
    }) ?? null
  )
}

const validFloor = (v: number | null | undefined, min = 0): number | null =>
  typeof v === 'number' && Number.isSafeInteger(v) && v >= min ? v : null

export function readSessionTurnData(
  home: string,
  sessionId: string,
  options: ReadSessionTurnDataOptions,
): SessionTurnData | undefined {
  const resolved = resolveSessionDbPath(home, sessionId)
  if (resolved.kind !== 'ok') return undefined
  if (options.ifChangedSince === resolved.stamp)
    return { unchanged: true, stamp: resolved.stamp }

  const metaFloor = validFloor(options.metaFloorIdx)
  const turnFloor = validFloor(options.turnMetaFloorIdx)
  const stepCursor = validFloor(options.lastStepIdx, -1)
  const limit =
    options.maxMetaRows === undefined
      ? DEFAULT_MAX_META_ROWS
      : Number.isSafeInteger(options.maxMetaRows) && options.maxMetaRows > 0
        ? options.maxMetaRows
        : 0
  const needMax = metaFloor !== null && limit > 0
  const needEst = turnFloor !== null && limit > 0
  const needSteps = options.checkStepsError === true && stepCursor !== null
  if (!needMax && !needEst && !needSteps) return { stamp: resolved.stamp }

  return withReadOnlyDb(resolved.dbPath, (db, tables) => {
    let maxContextTokens: number | undefined
    let estimatedTokensUsed: number | undefined
    if ((needMax || needEst) && tables.has('gen_metadata')) {
      const minFloor = Math.min(
        needMax ? metaFloor : Infinity,
        needEst ? turnFloor : Infinity,
      )
      const stmt = db.prepare(
        'SELECT idx, data FROM gen_metadata WHERE idx >= ? ORDER BY idx DESC LIMIT ?',
      )
      for (const row of stmt.iterate(minFloor, limit) as Iterable<{
        idx?: unknown
        data?: unknown
      }>) {
        if (typeof row.idx !== 'number' || !(row.data instanceof Uint8Array))
          continue
        const wantMax = needMax && maxContextTokens === undefined && row.idx >= metaFloor
        const wantEst = needEst && estimatedTokensUsed === undefined && row.idx >= turnFloor
        if (!wantMax && !wantEst) break
        const meta = extractContextWindowMetadata(row.data)
        if (!meta) continue
        if (wantMax && meta.maxContextTokens !== undefined)
          maxContextTokens = meta.maxContextTokens
        if (wantEst && meta.estimatedTokensUsed !== undefined)
          estimatedTokensUsed = meta.estimatedTokensUsed
        if ((!needMax || maxContextTokens !== undefined) && (!needEst || estimatedTokensUsed !== undefined))
          break
      }
    }

    let hiddenError: HiddenTurnError | undefined
    if (needSteps && tables.has('steps')) {
      const latest = db
        .prepare(
          'SELECT step_type AS type, substr(step_payload, 1, 16384) AS payload FROM steps WHERE idx > ? ORDER BY idx DESC LIMIT 1',
        )
        .get(stepCursor) as { type?: unknown; payload?: unknown } | undefined
      if (latest?.type === 17) {
        const reachedModel =
          db
            .prepare('SELECT 1 FROM steps WHERE idx > ? AND step_type = 15 LIMIT 1')
            .get(stepCursor) !== undefined
        const text =
          latest.payload instanceof Uint8Array
            ? Buffer.from(latest.payload).toString('utf8')
            : typeof latest.payload === 'string'
              ? latest.payload
              : ''
        hiddenError = classifyStepErrorPayload(text, reachedModel)
      }
    }

    return {
      stamp: resolved.stamp,
      ...(maxContextTokens !== undefined ? { maxContextTokens } : {}),
      ...(estimatedTokensUsed !== undefined ? { estimatedTokensUsed } : {}),
      ...(hiddenError !== undefined ? { hiddenError } : {}),
    }
  })
}
