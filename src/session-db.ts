import { rmSync, statSync } from 'node:fs'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { SIGN_IN_HINT, type LlmErrorCode } from './util.ts'

const MAX_VARINT_SHIFT = 63n
const DEFAULT_MAX_META_ROWS = 64
const VALID_SESSION_ID = /^(?!\.$)(?!.*\.\.)[A-Za-z0-9._-]+$/
const CTX_PATH = [1, 9, 10] as const

export interface ContextWindowMetadata { maxContextTokens?: number; estimatedTokensUsed?: number }
export interface SessionCursors { nextMetaIdx: number; lastStepIdx: number }
export interface HiddenTurnError { code: LlmErrorCode; message: string; needsRebuild?: boolean }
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

export function removeArtifacts(directory: string, names: readonly string[]): void {
  for (const name of names) {
    try { rmSync(join(directory, name), { recursive: true, force: true }) } catch { /* retry on next startup */ }
  }
}

export function removeSessionArtifacts(home: string, sessionId: string): void {
  if (!VALID_SESSION_ID.test(sessionId)) return
  const appData = join(home, 'agy')
  removeArtifacts(
    join(appData, 'conversations'),
    ['.db', '.db-wal', '.db-shm', '.db-journal'].map((e) => `${sessionId}${e}`),
  )
  removeArtifacts(join(appData, 'brain'), [sessionId])
  removeArtifacts(join(appData, 'annotations'), [`${sessionId}.pbtxt`])
}

function readVarint(buf: Uint8Array, pos: number): [bigint, number] | undefined {
  let value = 0n
  for (let shift = 0n; pos < buf.length && shift <= MAX_VARINT_SHIFT; shift += 7n) {
    const byte = buf[pos++]!
    value |= BigInt(byte & 0x7f) << shift
    if ((byte & 0x80) === 0) return [value, pos]
  }
  return undefined
}

function walkProto(
  buf: Uint8Array,
  onField: (field: number, wire: number, val: bigint, bytes?: Uint8Array) => void,
): void {
  for (let pos = 0; pos < buf.length; ) {
    const tag = readVarint(buf, pos)
    if (!tag) return
    pos = tag[1]
    const field = Number(tag[0] >> 3n)
    const wire = Number(tag[0] & 7n)
    if (field <= 0) return
    if (wire === 0) {
      const val = readVarint(buf, pos)
      if (!val) return
      onField(field, wire, val[0])
      pos = val[1]
    } else if (wire === 2) {
      const len = readVarint(buf, pos)
      const byteLen = len ? Number(len[0]) : -1
      if (!len || !Number.isSafeInteger(byteLen) || byteLen < 0 || len[1] + byteLen > buf.length) return
      onField(field, wire, 0n, buf.subarray(len[1], (pos = len[1] + byteLen)))
    } else if (wire === 1 && pos + 8 <= buf.length) pos += 8
    else if (wire === 5 && pos + 4 <= buf.length) pos += 4
    else return
  }
}

/** Decode `gen_metadata.data` along protobuf path `1 (chatModel) -> 9 (chatStart) -> 10 (ctxWindow) -> {1, 4}`. */
export function extractContextWindowMetadata(blob: Uint8Array): ContextWindowMetadata | undefined {
  if (!(blob instanceof Uint8Array) || blob.length === 0) return undefined
  let result: ContextWindowMetadata | undefined
  const descend = (buf: Uint8Array, depth: number): void => {
    const target = CTX_PATH[depth]
    if (target !== undefined) {
      walkProto(buf, (f, w, _v, bytes) => { if (f === target && w === 2 && bytes) descend(bytes, depth + 1) })
      return
    }
    const out: ContextWindowMetadata = {}
    walkProto(buf, (f, w, val) => {
      if (w !== 0 || (f !== 1 && f !== 4) || val <= 0n) return
      const num = Number(val)
      if (Number.isSafeInteger(num)) out[f === 1 ? 'estimatedTokensUsed' : 'maxContextTokens'] = num
    })
    if (out.maxContextTokens !== undefined || out.estimatedTokensUsed !== undefined) result = out
  }
  descend(blob, 0)
  return result
}

type ResolvedDb = { kind: 'ok'; dbPath: string; stamp: string } | { kind: 'missing' | 'invalid' }

function resolveSessionDb(home: string, sessionId: string): ResolvedDb {
  if (!VALID_SESSION_ID.test(sessionId)) return { kind: 'invalid' }
  const dbPath = join(home, 'agy', 'conversations', `${sessionId}.db`)
  const stat = (p: string) => statSync(p, { bigint: true, throwIfNoEntry: false })
  try {
    const db = stat(dbPath)
    if (!db) return { kind: 'missing' }
    if (!db.isFile()) return { kind: 'invalid' }
    const wal = stat(`${dbPath}-wal`)
    const journal = stat(`${dbPath}-journal`)
    const part = (st: ReturnType<typeof stat>) => `${st?.mtimeNs ?? 0n}:${st?.size ?? 0n}`
    return { kind: 'ok', dbPath, stamp: `${part(db)}|${part(wal)}|${part(journal)}` }
  } catch {
    return { kind: 'invalid' }
  }
}

const DURATION_RE = /^(?:(?:\d+(?:\.\d*)?|\.\d+)(?:ns|[\u00b5\u03bc]s|ms|s|m|h))+$/
const statusCode = (code: number) =>
  `\\b(?:http|status|code)\\s*[:=]?\\s*${code}\\b|\\(code\\s+${code}\\)|"code"\\s*:\\s*${code}`

const AUTH_RE = new RegExp(
  `authentication required|not logged in|\\bunauthenticated\\b|sign in|${statusCode(401)}`,
  'i',
)
const PERMISSION_DENIED_RE = new RegExp(`${statusCode(403)}|\\bpermission_denied\\b|\\bforbidden\\b`, 'i')
const CONTEXT_WINDOW_RE = /context.*(length|window|limit|overflow|exceeded)|too long|token limit|maximum.*tokens/i
const TIMEOUT_GUARD_RE = /\b(?:timeout|timed out|deadline)\b/i
const HARD_QUOTA_RE = new RegExp(
  [
    '\\bquota_exhausted\\b',
    'prepaid\\s+balance',
    'spend\\s+cap',
    'insufficient\\s+(?:funds|credits?|balance)',
    'billing\\s+(?:limit|exhausted|disabled|required)',
  ].join('|'),
  'i',
)
const SOFT_QUOTA_RE = /quota|\bexceeded your\b|\blimit reached\b/i
const RATE_LIMIT_PHRASE_RE = new RegExp(
  [
    '\\brate[\\s_-]+limit\\b',
    '\\btoo many requests\\b',
    '\\b(?:requests?|tokens?)\\s+per\\s+(?:minute|second)\\b',
    '\\b(?:rpm|tpm|qpm|qps)\\b',
  ].join('|'),
  'i',
)
const INVALID_THINKING_SIG_RE =
  /\bmessages\.\d+\.content\.\d+(?:\.thinking\.signature: Field required|: Invalid `signature` in `thinking` block)/
const RATE_LIMIT_429_RE = new RegExp(`${statusCode(429)}|\\bresource[\\s_-]?exhausted\\b`, 'i')
const OVERLOAD_RE = /\b(?:overloaded|capacity)\b/i
const RATE_LIMIT_RE = new RegExp(
  `${RATE_LIMIT_429_RE.source}|\\brate[\\s_-]+limit\\b|\\btoo many requests\\b|${OVERLOAD_RE.source}`,
  'i',
)
const NOT_FOUND_RE = /(?:HTTP\s+404|\(code\s+404\)|"code"\s*:\s*404|\bNOT_FOUND\b)/
const INVALID_ARGUMENT_RE = new RegExp(
  `${statusCode(400)}|\\binvalid_argument\\b|\\binvalid\\s+(?:image|request|argument)\\b|unable to process input image`,
  'i',
)

const isExplicitQuotaError = (text: string): boolean =>
  HARD_QUOTA_RE.test(text) ||
  (SOFT_QUOTA_RE.test(text) && !RATE_LIMIT_PHRASE_RE.test(text) && !CONTEXT_WINDOW_RE.test(text))

function extractPayloadField(payload: string, field: string): string | undefined {
  const m = new RegExp(`(?:"${field}"|\\b${field})\\s*:\\s*(?:"([^"]+)"|([^\\s,}"]+))`).exec(payload)
  return m?.[1] ?? m?.[2]
}

function retryDelayRaw(payload: string, fields: readonly string[]): string | undefined {
  for (const field of fields) {
    const raw = extractPayloadField(payload, field)?.trim()
    if (raw && DURATION_RE.test(raw) && /[1-9]/.test(raw)) return raw
  }
  return undefined
}

function withDetail(prefix: string, payload: string): string {
  const raw = (extractPayloadField(payload, 'message') ?? payload).replace(/\s+/g, ' ').trim()
  if (!raw) return prefix
  return `${prefix}: ${raw.length > 240 ? `${raw.slice(0, 237)}...` : raw}`
}

export function classifyErrorText(text: string): HiddenTurnError | null {
  if (AUTH_RE.test(text)) return { code: 'AUTH', message: `${SIGN_IN_HINT} (${text})` }
  if (/timeout|timed out|deadline/i.test(text)) return { code: 'TIMEOUT', message: text }
  if (CONTEXT_WINDOW_RE.test(text)) return { code: 'CONTEXT_WINDOW_EXCEEDED', message: text }
  if (isExplicitQuotaError(text)) return { code: 'QUOTA', message: text }
  if (RATE_LIMIT_RE.test(text)) return { code: 'RATE_LIMIT', message: text }
  if (INVALID_ARGUMENT_RE.test(text)) return { code: 'INVALID_REQUEST', message: text }
  if (PERMISSION_DENIED_RE.test(text)) return { code: 'SERVER', message: `Antigravity: ${text}` }
  return null
}

export function classifyStepErrorPayload(payload: string, reachedModel: boolean): HiddenTurnError | undefined {
  if (typeof payload !== 'string' || payload.length === 0) return undefined
  if (isExplicitQuotaError(payload)) {
    const reset = extractPayloadField(payload, 'quotaResetTimeStamp')
    const delay = retryDelayRaw(payload, ['quotaResetDelay', 'retryDelay'])
    const details = [reset && `resets at ${reset}`, delay && `retry in ${delay}`].filter(Boolean)
    return { code: 'QUOTA', message: `Antigravity quota exceeded${details.length ? ` (${details.join(', ')})` : ''}` }
  }
  if (AUTH_RE.test(payload)) return { code: 'AUTH', message: `${SIGN_IN_HINT} (401 UNAUTHENTICATED)` }
  if (INVALID_THINKING_SIG_RE.test(payload)) {
    return {
      code: 'PROVIDER_ERROR',
      needsRebuild: true,
      message: 'Antigravity rejected an invalid thinking signature; rebuilding session on the next turn',
    }
  }
  if (!TIMEOUT_GUARD_RE.test(payload) && CONTEXT_WINDOW_RE.test(payload)) {
    return { code: 'CONTEXT_WINDOW_EXCEEDED', message: withDetail('Antigravity context window exceeded', payload) }
  }
  if (RATE_LIMIT_RE.test(payload)) {
    const delay = retryDelayRaw(payload, ['retryDelay'])
    const base = RATE_LIMIT_429_RE.test(payload)
      ? 'Antigravity rate limit exceeded (429 RESOURCE_EXHAUSTED)'
      : OVERLOAD_RE.test(payload)
        ? 'Antigravity model is temporarily overloaded or at capacity'
        : 'Antigravity rate limit exceeded'
    return { code: 'RATE_LIMIT', message: `${base}${delay ? ` (retry in ${delay})` : ''}` }
  }
  if (PERMISSION_DENIED_RE.test(payload)) {
    return { code: 'SERVER', message: withDetail('Antigravity permission denied (403 PERMISSION_DENIED)', payload) }
  }
  if (NOT_FOUND_RE.test(payload)) {
    return reachedModel
      ? { code: 'SERVER', message: 'Antigravity upstream stream returned 404 after reaching the model' }
      : { code: 'UNKNOWN_MODEL', message: 'Antigravity model is unavailable (404 NOT_FOUND)' }
  }
  if (INVALID_ARGUMENT_RE.test(payload)) {
    const detail = /Unable to process input image/i.test(payload) ? ': Unable to process input image' : ''
    return { code: 'INVALID_REQUEST', message: `Antigravity rejected the request (400 INVALID_ARGUMENT)${detail}` }
  }
  return undefined
}

function withReadOnlyDb<T>(dbPath: string, fn: (db: DatabaseSync, tables: Set<string>) => T): T | undefined {
  let db: DatabaseSync | undefined
  try {
    db = new DatabaseSync(dbPath, { readOnly: true, timeout: 50 })
    const rows = db
      .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name IN ('gen_metadata', 'steps')")
      .all() as Array<{ name?: unknown }>
    return fn(db, new Set(rows.map((r) => r.name).filter((n): n is string => typeof n === 'string')))
  } catch {
    return undefined
  } finally {
    db?.close()
  }
}

export function readSessionCursors(home: string, sessionId: string): SessionCursors | null {
  const resolved = resolveSessionDb(home, sessionId)
  if (resolved.kind !== 'ok') return resolved.kind === 'missing' ? { nextMetaIdx: 0, lastStepIdx: -1 } : null
  return withReadOnlyDb(resolved.dbPath, (db, tables) => {
    const maxOf = (table: 'gen_metadata' | 'steps'): number | null | 'invalid' => {
      if (!tables.has(table)) return null
      const v = (db.prepare(`SELECT MAX(idx) AS m FROM ${table}`).get() as { m?: unknown } | undefined)?.m
      return v == null ? null : typeof v === 'number' && Number.isSafeInteger(v) ? v : 'invalid'
    }
    const metaMax = maxOf('gen_metadata')
    const stepMax = maxOf('steps')
    if (metaMax === 'invalid' || stepMax === 'invalid' || (metaMax !== null && !Number.isSafeInteger(metaMax + 1))) {
      return null
    }
    return { nextMetaIdx: metaMax === null ? 0 : Math.max(0, metaMax + 1), lastStepIdx: stepMax ?? -1 }
  }) ?? null
}

const validFloor = (v: number | null | undefined, min = 0): number | null =>
  typeof v === 'number' && Number.isSafeInteger(v) && v >= min ? v : null

export function readSessionTurnData(
  home: string,
  sessionId: string,
  options: ReadSessionTurnDataOptions,
): SessionTurnData | undefined {
  const resolved = resolveSessionDb(home, sessionId)
  if (resolved.kind !== 'ok') return undefined
  if (options.ifChangedSince === resolved.stamp) return { unchanged: true, stamp: resolved.stamp }

  const metaFloor = validFloor(options.metaFloorIdx)
  const turnFloor = validFloor(options.turnMetaFloorIdx)
  const stepCursor = validFloor(options.lastStepIdx, -1)
  const limit = options.maxMetaRows === undefined ? DEFAULT_MAX_META_ROWS : (validFloor(options.maxMetaRows, 1) ?? 0)
  const needMax = metaFloor !== null && limit > 0
  const needEst = turnFloor !== null && limit > 0
  const needSteps = options.checkStepsError === true && stepCursor !== null
  if (!needMax && !needEst && !needSteps) return { stamp: resolved.stamp }

  return withReadOnlyDb(resolved.dbPath, (db, tables) => {
    const out: SessionTurnData = { stamp: resolved.stamp }
    if ((needMax || needEst) && tables.has('gen_metadata')) {
      const minFloor = Math.min(needMax ? metaFloor : Infinity, needEst ? turnFloor : Infinity)
      const stmt = db.prepare('SELECT idx, data FROM gen_metadata WHERE idx >= ? ORDER BY idx DESC LIMIT ?')
      for (const row of stmt.iterate(minFloor, limit) as Iterable<{ idx?: unknown; data?: unknown }>) {
        if (typeof row.idx !== 'number' || !(row.data instanceof Uint8Array)) continue
        const wantMax = needMax && out.maxContextTokens === undefined && row.idx >= metaFloor
        const wantEst = needEst && out.estimatedTokensUsed === undefined && row.idx >= turnFloor
        if (!wantMax && !wantEst) break
        const meta = extractContextWindowMetadata(row.data)
        if (!meta) continue
        if (wantMax && meta.maxContextTokens !== undefined) out.maxContextTokens = meta.maxContextTokens
        if (wantEst && meta.estimatedTokensUsed !== undefined) out.estimatedTokensUsed = meta.estimatedTokensUsed
        if ((!needMax || out.maxContextTokens !== undefined) && (!needEst || out.estimatedTokensUsed !== undefined)) {
          break
        }
      }
    }
    if (needSteps && tables.has('steps')) {
      const latest = db
        .prepare(
          'SELECT step_type AS type, substr(step_payload, 1, 16384) AS payload' +
            ' FROM steps WHERE idx > ? ORDER BY idx DESC LIMIT 1',
        )
        .get(stepCursor) as { type?: unknown; payload?: unknown } | undefined
      if (latest?.type === 17) {
        const reached =
          db.prepare('SELECT 1 FROM steps WHERE idx > ? AND step_type = 15 LIMIT 1').get(stepCursor) !== undefined
        const text = latest.payload instanceof Uint8Array
          ? Buffer.from(latest.payload).toString('utf8')
          : typeof latest.payload === 'string' ? latest.payload : ''
        const err = classifyStepErrorPayload(text, reached)
        if (err) out.hiddenError = err
      }
    }
    return out
  })
}
