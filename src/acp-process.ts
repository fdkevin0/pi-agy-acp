import type { Readable, Writable } from 'node:stream'
import { isRecord } from './util.ts'

export const MAX_LINE_CHARS = 16 * 1024 * 1024

export interface JsonRpcErrorObject { code: number; message: string; data?: unknown }

export class JsonRpcRemoteError extends Error {
  override readonly name = 'JsonRpcRemoteError'
  readonly method: string
  readonly rpc: JsonRpcErrorObject
  constructor(method: string, rpc: JsonRpcErrorObject) {
    super(`${method}: ${rpc.message}`); this.method = method; this.rpc = rpc
  }
}

export class JsonRpcClosedError extends Error { override readonly name = 'JsonRpcClosedError' }

export interface AcpChild {
  stdin: Writable; stdout: Readable
  exited: Promise<{ code: number | null; signal: string | null }>
  terminate(): void; stderrTail(): string
}
export type AcpSpawner = (argv: readonly string[], cwd: string) => AcpChild
export interface AcpToolCallMeta {
  mcpServerName?: string; serverName?: string; server?: string
  mcpToolName?: string; toolName?: string; tool?: string; [key: string]: unknown
}
interface AcpToolCallRef {
  toolCallId?: string; name?: string; title?: string; kind?: string
  mcpServerName?: string; mcpToolName?: string; _meta?: AcpToolCallMeta
}
export interface AcpConfigOptionValue { value: string; name?: string }
export interface AcpConfigOptionGroup { group: string; options: AcpConfigOptionValue[] }
export interface AcpConfigOption {
  id: string; category?: string; currentValue?: string; options?: (AcpConfigOptionValue | AcpConfigOptionGroup)[]
}
export interface AcpSessionUpdate extends AcpToolCallRef {
  sessionUpdate: string; content?: { type: string; text?: string }
  configOptions?: AcpConfigOption[]; used?: number; size?: number; [key: string]: unknown
}
export interface AcpPermissionRequest {
  sessionId: string; toolCall?: AcpToolCallRef & { rawInput?: unknown }
  options: { optionId: string; name?: string; kind: string }[]
}
export type AcpPermissionOutcome = { outcome: 'selected'; optionId: string } | { outcome: 'cancelled' }
export interface AcpSessionListener {
  onUpdate(update: AcpSessionUpdate): void
  onPermission?(request: AcpPermissionRequest): AcpPermissionOutcome | undefined
}
export interface AcpInitializeResult {
  agentInfo?: { version?: string }; agentCapabilities?: { promptCapabilities?: { image?: boolean } }
}
export interface AcpTierInfo { id?: string; name?: string }
export interface AcpSessionResult {
  sessionId: string; configOptions?: AcpConfigOption[]
  models?: { availableModels?: { modelId: string; name?: string }[] }
  _meta?: { antigravity?: { tier?: AcpTierInfo } }
}
export interface AcpPromptResult {
  stopReason: string
  usage?: {
    inputTokens?: number; outputTokens?: number; cachedReadTokens?: number
    cachedWriteTokens?: number; thoughtTokens?: number; totalTokens?: number
  }
}
export interface AcpProcessOptions {
  argv: readonly string[]; cwd: string; spawn: AcpSpawner; clientName: string; clientVersion: string
  onExit?: (error: Error) => void; log?: (message: string) => void
}
interface PendingRequest { method: string; resolve(value: unknown): void; reject(error: Error): void }

export class AcpProcess {
  private readonly listeners = new Map<string, AcpSessionListener>()
  private readonly pending = new Map<number, PendingRequest>()
  private readonly options: AcpProcessOptions
  private child: AcpChild | undefined; private exitError: Error | undefined
  private buffer = ''; private nextId = 1

  constructor(options: AcpProcessOptions) { this.options = options }
  get alive(): boolean { return this.child !== undefined && !this.exitError }

  async start(timeoutMs: number): Promise<AcpInitializeResult | undefined> {
    const child = this.options.spawn(this.options.argv, this.options.cwd)
    this.child = child
    child.stdout.setEncoding('utf8')
    child.stdout.on('data', (chunk: string) => this.onData(chunk))
    child.stdout.on('end', () => this.fail(new JsonRpcClosedError('ACP stream ended')))
    child.stdout.on('error', (error: Error) => this.fail(error))
    child.stdin.on('error', (error: Error) => this.fail(error))
    void child.exited.then(({ code, signal }) => {
      this.child = undefined
      const tail = child.stderrTail().trim().split('\n').slice(-5).join(' | ')
      const suffix = tail ? `: ${tail}` : ''
      this.fail(new Error(`agy acp exited (code=${code ?? 'null'} signal=${signal ?? 'null'})${suffix}`))
    })
    const clientInfo = { name: this.options.clientName, version: this.options.clientVersion }
    return this.request<AcpInitializeResult | undefined>(
      'initialize', { protocolVersion: 1, clientCapabilities: {}, clientInfo }, timeoutMs,
    )
  }

  stop(): void { this.fail(new Error('ACP process stopped')) }
  cancel(sessionId: string): void { this.write({ jsonrpc: '2.0', method: 'session/cancel', params: { sessionId } }) }

  prompt(sessionId: string, prompt: readonly unknown[]): Promise<AcpPromptResult> {
    return this.request('session/prompt', { sessionId, prompt })
  }

  async newSession(
    params: Record<string, unknown>, listener: AcpSessionListener, timeoutMs: number,
  ): Promise<AcpSessionResult> {
    const result = await this.request<AcpSessionResult>('session/new', params, timeoutMs)
    if (this.alive) this.listeners.set(result.sessionId, listener)
    return result
  }

  async setConfigOption(sessionId: string, configId: string, value: string): Promise<AcpConfigOption[]> {
    const res = await this.request<{ configOptions?: AcpConfigOption[] }>(
      'session/set_config_option', { sessionId, configId, value }, 60_000,
    )
    return res?.configOptions ?? []
  }

  async closeSession(sessionId: string): Promise<void> {
    this.listeners.delete(sessionId)
    if (this.alive) try { await this.request('session/close', { sessionId }, 15_000) } catch {}
  }

  private request<T = unknown>(method: string, params: unknown, timeoutMs?: number): Promise<T> {
    if (!this.alive) {
      const detail = this.exitError ? ` (${this.exitError.message})` : ''
      return Promise.reject(new JsonRpcClosedError(`${method}: ACP link unavailable${detail}`))
    }
    const id = this.nextId++
    return new Promise<T>((resolve, reject) => {
      const onTimeout = () => {
        this.pending.delete(id)
        reject(new Error(`${method}: no response within ${timeoutMs}ms`))
      }
      const timer = timeoutMs && timeoutMs > 0 ? setTimeout(onTimeout, timeoutMs) : undefined
      const finish = <A>(fn: (arg: A) => void) => (arg: A) => { if (timer !== undefined) clearTimeout(timer); fn(arg) }
      this.pending.set(id, { method, resolve: finish((v) => resolve(v as T)), reject: finish(reject) })
      this.write({ jsonrpc: '2.0', id, method, params })
    })
  }

  private write(message: unknown): void {
    if (!this.alive || !this.child) return
    try { this.child.stdin.write(`${JSON.stringify(message)}\n`) }
    catch (error) { this.fail(error instanceof Error ? error : new Error(String(error))) }
  }

  private fail(error: Error): void {
    if (this.exitError) return
    this.exitError = error; this.buffer = ''
    const child = this.child
    this.child = undefined
    this.listeners.clear()
    for (const [id, pending] of this.pending) {
      this.pending.delete(id)
      pending.reject(new JsonRpcClosedError(`${pending.method}: ${error.message}`))
    }
    child?.terminate()
    this.options.onExit?.(error)
  }

  private onData(chunk: string): void {
    if (this.exitError) return
    this.buffer += chunk
    let start = 0
    const overflow = () => {
      this.options.log?.(`acp: dropped frame: frame exceeded ${MAX_LINE_CHARS} character limit`)
      this.fail(new JsonRpcClosedError('ACP frame exceeded 16 MiB limit'))
    }
    for (let nl = this.buffer.indexOf('\n'); nl >= 0; nl = this.buffer.indexOf('\n', start)) {
      if (nl - start > MAX_LINE_CHARS) return overflow()
      const line = this.buffer.slice(start, nl).trim()
      start = nl + 1
      if (line.length > 0) this.onLine(line)
      if (this.exitError) return
    }
    if (this.buffer.length - start > MAX_LINE_CHARS) return overflow()
    if (start === this.buffer.length) this.buffer = ''
    else if (start > 0) this.buffer = Buffer.from(this.buffer.slice(start), 'utf16le').toString('utf16le')
  }

  private onLine(line: string): void {
    let message: Record<string, unknown>
    try {
      const parsed: unknown = JSON.parse(line)
      if (!isRecord(parsed)) throw new Error('not an object')
      message = parsed
    } catch { return void this.options.log?.(`acp: dropped frame: unparsable frame: ${line.slice(0, 200)}`) }
    const method = typeof message.method === 'string' ? message.method : undefined
    const id = message.id
    if (method === undefined) {
      if (typeof id !== 'number') {
        this.options.log?.(`acp: dropped frame: response without numeric id: ${line.slice(0, 200)}`)
        return
      }
      const pending = this.pending.get(id)
      if (!pending) return
      this.pending.delete(id)
      if (message.error === undefined) return pending.resolve(message.result)
      if (!isRecord(message.error)) {
        this.options.log?.(`acp: dropped frame: invalid error response for id ${id}: ${line.slice(0, 200)}`)
        const err = new JsonRpcRemoteError(pending.method, { code: -32603, message: 'invalid error response' })
        return pending.reject(err)
      }
      const rpc = message.error
      return pending.reject(new JsonRpcRemoteError(pending.method, {
        code: typeof rpc.code === 'number' ? rpc.code : -32603,
        message: typeof rpc.message === 'string' ? rpc.message : 'unknown error',
        ...(rpc.data !== undefined ? { data: rpc.data } : {}),
      }))
    }
    const p = message.params
    if (id === undefined || id === null) {
      try {
        if (method === 'session/update' && isRecord(p) && typeof p.sessionId === 'string' && isRecord(p.update))
          this.listeners.get(p.sessionId)?.onUpdate(p.update as AcpSessionUpdate)
      } catch (error) {
        this.options.log?.(`acp: dropped frame: notification handler for ${method} failed: ${String(error)}`)
      }
      return
    }
    if (method === 'session/request_permission') {
      try {
        const outcome = isRecord(p) && typeof p.sessionId === 'string'
          ? this.listeners.get(p.sessionId)?.onPermission?.(p as unknown as AcpPermissionRequest)
          : undefined
        return this.write({ jsonrpc: '2.0', id, result: { outcome: outcome ?? { outcome: 'cancelled' } } })
      } catch (error) {
        const rpc = error instanceof JsonRpcRemoteError
          ? error.rpc
          : { code: -32603, message: error instanceof Error ? error.message : String(error) }
        return this.write({ jsonrpc: '2.0', id, error: rpc })
      }
    }
    this.options.log?.(`acp: refused agent request ${method}`)
    this.write({ jsonrpc: '2.0', id, error: { code: -32601, message: `${method} is not supported by Pi` } })
  }
}
