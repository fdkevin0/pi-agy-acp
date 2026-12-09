import { createHash, randomBytes } from 'node:crypto'
import { chmodSync, mkdirSync, readFileSync, renameSync, statSync, unlinkSync, writeFileSync } from 'node:fs'
import { basename, dirname, join } from 'node:path'

export const VERSION: string = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')).version
export const EFFORTS = ['low', 'medium', 'high', 'xhigh', 'max'] as const
export type Effort = (typeof EFFORTS)[number]
export const EFFORT_PATTERN = [...EFFORTS].sort((a, b) => b.length - a.length).join('|')
export const SIGN_IN_HINT =
  'Antigravity requires sign-in: run `agy` once in a terminal or `agy acp --login` for headless/SSH setups'

export type QuotaDisplay = 'used' | 'remaining'
export const DEFAULT_QUOTA_DISPLAY: QuotaDisplay = 'used'

export const DEFAULT_CONFIG = {
  provider: 'antigravity-acp', displayName: 'Antigravity ACP', command: '', home: '',
  defaultEffort: 'high' as Effort, maxLiveSessions: 16, idleSessionTtlMs: 1_800_000,
  parkSettleMs: 250, keepAliveMs: 15_000, relayAfterMs: 85_000, longDecodeContinuations: 3, quotaTtlMs: 120_000,
}
export type Config = typeof DEFAULT_CONFIG

export type ContentBlock =
  | { type: 'text'; text: string }
  | { type: 'reasoning'; text: string }
  | { type: 'tool-call'; id: string; name: string; arguments: string }
  | { type: 'image'; data: string; mimeType: string }

export type RequestMessage = { id?: string; content: readonly ContentBlock[] } & (
  | { role: 'user' | 'system' }
  | { role: 'assistant'; source: { kind: string; provider: string } }
  | { role: 'tool'; toolCallId: string; isError?: boolean }
)

export interface ToolSchema { name: string; description: string; parameters: Record<string, unknown> }
export interface BridgeTool { name: string; description: string; inputSchema: Record<string, unknown> }

export interface GenerateOptions {
  model: string; messages: readonly RequestMessage[]; system?: string; tools?: readonly ToolSchema[]
  signal?: AbortSignal; sessionId?: string; reasoningEffort?: string
}

export interface TokenUsage {
  inputTokens: number; outputTokens: number; totalTokens: number
  cacheReadTokens?: number; cacheWriteTokens?: number; reasoningTokens?: number
}

export type LlmErrorCode =
  | 'ABORTED' | 'AUTH' | 'CONTEXT_WINDOW_EXCEEDED' | 'EMPTY_RESPONSE' | 'INVALID_PAYLOAD'
  | 'INVALID_REQUEST' | 'PROVIDER_ERROR' | 'QUOTA' | 'RATE_LIMIT' | 'REFUSAL' | 'SERVER'
  | 'TIMEOUT' | 'TRANSPORT' | 'UNKNOWN_MODEL'

export class LlmError extends Error {
  readonly code: LlmErrorCode
  constructor(message: string, code: LlmErrorCode, options?: ErrorOptions) { super(message, options); this.code = code }
}

export const isRecord = (v: unknown): v is Record<string, unknown> =>
  v !== null && typeof v === 'object' && !Array.isArray(v)

export const asEffort = (v: string | undefined): Effort | undefined =>
  EFFORTS.includes(v as Effort) ? (v as Effort) : undefined

export const asQuotaDisplay = (v: string | undefined): QuotaDisplay | undefined => {
  const n = v?.trim().toLowerCase()
  return n === 'used' || n === 'remaining' ? n : undefined
}

export const digest = (value: unknown): string =>
  createHash('sha256').update(JSON.stringify(value)).digest('hex').slice(0, 24)

export function readJson(path: string): Record<string, unknown> {
  try {
    const parsed: unknown = JSON.parse(readFileSync(path, 'utf8'))
    return isRecord(parsed) ? parsed : {}
  } catch { return {} }
}

export function writeJson(path: string, value: unknown, options?: { mode?: number; ifChanged?: boolean }): void {
  mkdirSync(dirname(path), { recursive: true })
  atomicWriteFile(path, `${JSON.stringify(value, null, 2)}\n`, options)
}

export function atomicWriteFile(
  path: string, content: string | Uint8Array, options?: { mode?: number; ifChanged?: boolean },
): void {
  const existing = statSync(path, { throwIfNoEntry: false })
  if (existing !== undefined) {
    if (!existing.isFile()) throw new Error(`Refusing to overwrite non-file: ${path}`)
    if (options?.ifChanged) {
      const same = typeof content === 'string'
        ? readFileSync(path, 'utf8') === content
        : Buffer.compare(readFileSync(path), content) === 0
      if (same) return
    }
  }
  const tmpPath = join(dirname(path), `.${basename(path)}.${process.pid}.${randomBytes(6).toString('hex')}.tmp`)
  try {
    writeFileSync(tmpPath, content, { flag: 'wx', mode: options?.mode ?? 0o666 })
    if (options?.mode !== undefined) {
      try { chmodSync(tmpPath, options.mode) } catch { /* Mode bits are advisory on Windows. */ }
    }
    renameSync(tmpPath, path)
  } catch (error) {
    try { unlinkSync(tmpPath) } catch { /* Best-effort temp cleanup. */ }
    throw error
  }
}

export function abortable<T>(promise: Promise<T>, signal?: AbortSignal): Promise<T> {
  if (!signal) return promise
  if (signal.aborted) { promise.catch(() => {}); return Promise.reject(signal.reason) }
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => reject(signal.reason)
    signal.addEventListener('abort', onAbort, { once: true })
    promise.finally(() => signal.removeEventListener('abort', onAbort)).then(resolve, reject)
  })
}

export class AsyncQueue<T> {
  private readonly items: T[] = []
  private waiter: (() => void) | undefined

  push(item: T): void {
    this.items.push(item)
    const wake = this.waiter
    this.waiter = undefined
    wake?.()
  }

  peek(): T | undefined { return this.items[0] }
  shift(): T | undefined { return this.items.shift() }

  async wait(signal?: AbortSignal, timeoutMs?: number): Promise<boolean> {
    if (signal?.aborted) return false
    if (this.items.length > 0) return true
    return new Promise<boolean>((resolve) => {
      let timer: ReturnType<typeof setTimeout> | undefined
      const finish = (value: boolean) => {
        if (timer !== undefined) clearTimeout(timer)
        signal?.removeEventListener('abort', onAbort)
        if (this.waiter === wake) this.waiter = undefined
        resolve(value)
      }
      const wake = () => finish(true)
      const onAbort = () => finish(false)
      this.waiter = wake
      signal?.addEventListener('abort', onAbort, { once: true })
      if (timeoutMs !== undefined) timer = setTimeout(() => finish(this.items.length > 0), timeoutMs)
    })
  }
}

export class KeyedMutex {
  private readonly tails = new Map<string, Promise<void>>()

  async acquire(key: string, signal?: AbortSignal): Promise<() => void> {
    const previous = this.tails.get(key) ?? Promise.resolve()
    const { promise: current, resolve: release } = Promise.withResolvers<void>()
    const tail = previous.then(() => current)
    this.tails.set(key, tail)
    void tail.then(() => { if (this.tails.get(key) === tail) this.tails.delete(key) })
    try {
      await abortable(previous, signal)
      signal?.throwIfAborted()
      return release
    } catch (error) {
      release()
      throw error
    }
  }
}
