import type { Readable, Writable } from 'node:stream'
import { JsonRpcPeer, JsonRpcRemoteError } from './jsonrpc.ts'
import { isRecord } from './util.ts'

export interface AcpChild {
  stdin: Writable
  stdout: Readable
  exited: Promise<{ code: number | null; signal: string | null }>
  terminate(): void
  stderrTail(): string
}

export type AcpSpawner = (argv: readonly string[], cwd: string) => AcpChild

export interface AcpSessionListener {
  onUpdate(update: AcpSessionUpdate): void
  onPermission?(request: AcpPermissionRequest): AcpPermissionOutcome | undefined
}

export interface AcpToolCallMeta {
  mcpServerName?: string
  serverName?: string
  server?: string
  mcpToolName?: string
  toolName?: string
  tool?: string
  [key: string]: unknown
}

export interface AcpSessionUpdate {
  sessionUpdate: string
  content?: { type: string; text?: string }
  toolCallId?: string
  name?: string
  title?: string
  status?: string
  kind?: string
  mcpServerName?: string
  mcpToolName?: string
  _meta?: AcpToolCallMeta
  configOptions?: AcpConfigOption[]
  used?: number
  size?: number
  [key: string]: unknown
}

export interface AcpConfigOptionValue {
  value: string
  name?: string
  description?: string
}

export interface AcpConfigOptionGroup {
  group: string
  name?: string
  options: AcpConfigOptionValue[]
}

export interface AcpConfigOption {
  id: string
  name?: string
  category?: string
  type?: string
  currentValue?: string
  options?: (AcpConfigOptionValue | AcpConfigOptionGroup)[]
}

export interface AcpInitializeResult {
  protocolVersion?: number
  agentInfo?: { name?: string; version?: string }
  agentCapabilities?: {
    promptCapabilities?: { image?: boolean; audio?: boolean; embeddedContext?: boolean }
    sessionCapabilities?: { resume?: Record<string, unknown>; fork?: Record<string, unknown> }
  }
}

export interface AcpPermissionRequest {
  sessionId: string
  toolCall?: {
    toolCallId?: string
    name?: string
    title?: string
    kind?: string
    rawInput?: unknown
    mcpServerName?: string
    mcpToolName?: string
    _meta?: AcpToolCallMeta
  }
  options: { optionId: string; name?: string; kind: string }[]
}

export type AcpPermissionOutcome =
  | { outcome: 'selected'; optionId: string }
  | { outcome: 'cancelled' }

export interface AcpTierInfo {
  id?: string
  name?: string
  upgradeUri?: string
}

export interface AcpSessionResult {
  sessionId: string
  configOptions?: AcpConfigOption[]
  models?: {
    availableModels?: { modelId: string; name?: string }[]
    currentModelId?: string
  }
  _meta?: { antigravity?: { tier?: AcpTierInfo } }
}

export interface AcpPromptResult {
  stopReason: string
  usage?: {
    inputTokens?: number
    outputTokens?: number
    cachedReadTokens?: number
    cachedWriteTokens?: number
    thoughtTokens?: number
    totalTokens?: number
  }
}

export interface AcpProcessOptions {
  argv: readonly string[]
  cwd: string
  spawn: AcpSpawner
  clientName: string
  clientVersion: string
  log?: (message: string) => void
}

export class AcpProcess {
  private readonly listeners = new Map<string, AcpSessionListener>()
  private readonly exitListeners = new Set<(error: Error) => void>()
  private readonly options: AcpProcessOptions
  private child: AcpChild | undefined
  private peer: JsonRpcPeer | undefined
  private exitError: Error | undefined

  constructor(options: AcpProcessOptions) {
    this.options = options
  }

  get alive(): boolean {
    return this.peer !== undefined && !this.peer.isClosed && this.exitError === undefined
  }

  onExit(listener: (error: Error) => void): () => void {
    this.exitListeners.add(listener)
    return () => this.exitListeners.delete(listener)
  }

  async start(timeoutMs: number): Promise<AcpInitializeResult | undefined> {
    const child = this.options.spawn(this.options.argv, this.options.cwd)
    this.child = child
    const peer = new JsonRpcPeer(child.stdout, child.stdin, {
      onRequest: (method, params) => this.onRequest(method, params),
      onNotification: (method, params) => this.onNotification(method, params),
      onClose: (error) => {
        this.terminateChild()
        this.fail(error)
      },
      onProtocolError: (detail) => this.options.log?.(`acp: dropped frame: ${detail}`),
    })
    this.peer = peer
    void child.exited.then(({ code, signal }) => {
      this.child = undefined
      const tail = child.stderrTail().trim().split('\n').slice(-5).join(' | ')
      const error = new Error(
        `agy acp exited (code=${code ?? 'null'} signal=${signal ?? 'null'})${tail ? `: ${tail}` : ''}`,
      )
      peer.close(error)
      this.fail(error)
    })
    return peer.request<AcpInitializeResult | undefined>(
      'initialize',
      {
        protocolVersion: 1,
        clientCapabilities: {},
        clientInfo: { name: this.options.clientName, version: this.options.clientVersion },
      },
      { timeoutMs },
    )
  }

  stop(): void {
    const error = new Error('ACP process stopped')
    this.fail(error)
    this.peer?.close(error)
    this.terminateChild()
  }

  private terminateChild(): void {
    const child = this.child
    this.child = undefined
    child?.terminate()
  }

  async newSession(
    params: Record<string, unknown>,
    listener: AcpSessionListener,
    timeoutMs: number,
  ): Promise<AcpSessionResult> {
    const result = await this.link().request<AcpSessionResult>('session/new', params, { timeoutMs })
    if (this.alive) this.listeners.set(result.sessionId, listener)
    return result
  }

  async setConfigOption(
    sessionId: string,
    configId: string,
    value: string,
  ): Promise<AcpConfigOption[]> {
    const result = await this.link().request<{ configOptions?: AcpConfigOption[] }>(
      'session/set_config_option',
      { sessionId, configId, value },
      { timeoutMs: 60_000 },
    )
    return result?.configOptions ?? []
  }

  prompt(sessionId: string, prompt: readonly unknown[]): Promise<AcpPromptResult> {
    return this.link().request<AcpPromptResult>('session/prompt', { sessionId, prompt })
  }

  cancel(sessionId: string): void {
    this.peer?.notify('session/cancel', { sessionId })
  }

  async closeSession(sessionId: string): Promise<void> {
    this.listeners.delete(sessionId)
    if (!this.alive) return
    try {
      await this.link().request('session/close', { sessionId }, { timeoutMs: 15_000 })
    } catch {
      // Unclosed sessions are released with their worker on process exit.
    }
  }

  private link(): JsonRpcPeer {
    if (!this.alive || this.peer === undefined) {
      throw new Error(
        `ACP link unavailable${this.exitError ? `: ${this.exitError.message}` : ''}`,
      )
    }
    return this.peer
  }

  private fail(error: Error): void {
    if (this.exitError !== undefined) return
    this.exitError = error
    this.listeners.clear()
    for (const listener of this.exitListeners) listener(error)
  }

  private onNotification(method: string, params: unknown): void {
    if (
      method !== 'session/update' ||
      !isRecord(params) ||
      typeof params.sessionId !== 'string' ||
      !isRecord(params.update)
    )
      return
    this.listeners.get(params.sessionId)?.onUpdate(params.update as AcpSessionUpdate)
  }

  private onRequest(method: string, params: unknown): unknown {
    if (method === 'session/request_permission') {
      if (!isRecord(params) || typeof params.sessionId !== 'string')
        return { outcome: { outcome: 'cancelled' } }
      const request = params as unknown as AcpPermissionRequest
      const outcome = this.listeners.get(request.sessionId)?.onPermission?.(request)
      return { outcome: outcome ?? { outcome: 'cancelled' } }
    }
    this.options.log?.(`acp: refused agent request ${method}`)
    throw new JsonRpcRemoteError(method, {
      code: -32601,
      message: `${method} is not supported by Pi`,
    })
  }
}
