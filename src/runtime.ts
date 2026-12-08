import { randomBytes, timingSafeEqual } from 'node:crypto'
import { join } from 'node:path'
import {
  AcpProcess,
  type AcpConfigOption,
  type AcpPermissionOutcome,
  type AcpPermissionRequest,
  type AcpPromptResult,
  type AcpSessionUpdate,
  type AcpSpawner,
} from './acp-process.ts'
import {
  findConfigOption,
  flattenConfigOptions,
  ModelCatalog,
  nearestEffort,
  offeredEffortsFrom,
} from './catalog.ts'
import { asEffort, DEFAULT_CONFIG, VERSION, type Config, type Effort } from './config.ts'
import {
  bridgeSystemPrompt,
  inputPrompt,
  openingPrompts,
  renderTranscript,
  splitSystem,
  type AcpPromptBlock,
} from './history.ts'
import type { CommandRunner } from './host.ts'
import { JsonRpcClosedError, JsonRpcRemoteError } from './jsonrpc.ts'
import {
  AGENT_TOOL_PREFIX,
  AWAIT_TOOL,
  AWAIT_TOOL_NAME,
  CALL_TOOL,
  CALL_TOOL_NAME,
  compactBridgeTool,
  consumeToolDelta,
  MCP_SERVER_NAME,
  McpBridge,
  toBridgeTools,
  type BridgeCallRequest,
  type BridgeContent,
  type BridgeTool,
  type BridgeToolResult,
} from './mcp-bridge.ts'
import {
  decidePermission,
  recordReportedToolCall,
  type ReportedToolCall,
} from './permissions.ts'
import {
  assertSupportedAgyVersion,
  binaryFingerprint,
  BRIDGE_AGENT,
  defaultAgyHomes,
  defaultHome,
  isDefaultPiAgyHome,
  prepareHome,
  readVersion,
  resolveAgyBinary,
  syncOAuthToken,
} from './preflight.ts'
import { LlmError } from './protocol.ts'
import type {
  ContentBlock,
  GenerateOptions,
  RequestMessage,
  StreamChunk,
} from './protocol.ts'
import {
  createEmailCache,
  QuotaReader,
  type AccountInfo,
  type QuotaSnapshot,
} from './quota.ts'
import {
  AUTH_RE,
  CONTEXT_WINDOW_RE,
  INVALID_ARGUMENT_RE,
  isExplicitQuotaError,
  PERMISSION_DENIED_RE,
  RATE_LIMIT_RE,
  readSessionCursors,
  readSessionTurnData,
  removeSessionArtifacts,
  type HiddenTurnError,
} from './session-db.ts'
import { ABORTED_CHUNK, AcpTurn, pumpStep } from './turn.ts'
import { abortable, digest, isRecord, KeyedMutex } from './util.ts'

export interface PreflightResult {
  binary: string
  version: string
  home: string
  workspace: string
  logFile: string
}

export interface RuntimeHost {
  config: Config
  spawnAcp: AcpSpawner
  runCommand: CommandRunner
  log: { info(message: string): void; warn(message: string): void }
  onModelsChanged(): void
  relayAfterMs?: number
  quotaNow?: () => number
  monotonicNow?: () => number
}

export interface RuntimeStatus {
  state: 'idle' | 'starting' | 'ready' | 'error'
  error?: string
  binary?: string
  version?: string
  home: string
  account?: AccountInfo
  contextWindow?: number
  defaultEffort: Effort
  models: {
    id: string
    name: string
    efforts: readonly Effort[]
    fixedEffort?: Effort
    contextWindow?: number
  }[]
  efforts: string[]
  liveSessions: number
  activeTurns: number
  lastTurn?: {
    model: string
    effort: string
    steps: number
    outcome: 'completed' | 'aborted' | 'error'
    durationMs: number
    retryNotices: number
    usage?: AcpPromptResult['usage']
    at: string
  }
}

interface LiveSession {
  readonly sessionId: string
  readonly process: AcpProcess
  readonly tenantKey: string
  configOptions: AcpConfigOption[]
  readonly advertisedToolDigests: ReadonlyMap<string, string>
  readonly knownTools: Map<string, string>
  readonly reportedToolCalls: Map<string, ReportedToolCall>
  model: string | undefined
  effort: Effort | undefined
  metaFloorIdx: number | null
  lastDbStamp?: string
}

interface TenantBinding {
  readonly conv: Conversation
  readonly secret: string
  readonly advertisedTools: readonly BridgeTool[]
}

interface Conversation {
  readonly key: string
  session: LiveSession | undefined
  systemHash: string | undefined
  toolNames: Set<string>
  inUse: boolean
  knownIds: string[] | undefined
  issuedIds: Set<string>
  turn: AcpTurn | undefined
  needsRebuild: boolean
  lastUsedMs: number
  idleMs: number
}

const CONTINUE_PROMPT =
  'Continue exactly where your previous output stopped. Do not repeat any earlier text.'
const SWEEP_INTERVAL_MS = 60_000
const CAPACITY_KEY = '__capacity__'

export class AntigravityRuntime {
  readonly bridge: McpBridge
  readonly catalog: ModelCatalog
  readonly quota: QuotaReader
  private readonly home: string
  private readonly host: RuntimeHost
  private readonly monotonicNow: () => number
  private readonly conversations = new Map<string, Conversation>()
  private readonly tenants = new Map<string, TenantBinding>()
  private readonly mutex = new KeyedMutex()
  private readonly shutdown = new AbortController()

  private process: AcpProcess | undefined
  private starting: Promise<AcpProcess> | undefined
  private preflight: PreflightResult | undefined
  private preflightPromise: Promise<PreflightResult> | undefined
  private warmupPromise: Promise<void> | undefined
  private state: RuntimeStatus['state'] = 'idle'
  private lastError: string | undefined
  private sweeper: ReturnType<typeof setInterval> | undefined
  private lastSweepAtMs: number
  private activeStreams = 0
  private processIdleMs = 0
  private readonly readEmail: (paths: readonly string[]) => string | undefined
  private lastTurn: RuntimeStatus['lastTurn']
  private lifecycle: 'active' | 'disposing' | 'disposed' = 'active'
  private disposal: Promise<void> | undefined

  constructor(host: RuntimeHost) {
    this.host = host
    this.monotonicNow = host.monotonicNow ?? (() => performance.now())
    this.readEmail = createEmailCache(this.monotonicNow)
    this.lastSweepAtMs = this.monotonicNow()
    this.home = host.config.home || defaultHome()
    this.catalog = new ModelCatalog(
      join(this.home, 'catalog.json'),
      this.currentBinaryFingerprint(),
    )
    this.bridge = new McpBridge(
      {
        listTools: (key) => this.listTools(key),
        callTool: (req) => this.callTool(req),
        authorize: (key, token) => this.authorizeTenant(key, token),
      },
      { keepAliveMs: host.config.keepAliveMs, log: (m) => host.log.info(m) },
    )
    this.quota = new QuotaReader(
      () => resolveAgyBinary(host.config.command),
      host.runCommand,
      host.config.quotaTtlMs,
      host.quotaNow,
    )
  }

  contextWindowFor(model: string): number {
    return this.catalog.contextWindowFor(model) ?? 0
  }

  effectiveEffort(model: string, requested: Effort): Effort {
    const offered = this.catalog.effortsFor(model)
    return offered.length > 0
      ? nearestEffort(requested, offered)
      : (this.catalog.fixedEffort(model) ?? requested)
  }

  status(modelId?: string): RuntimeStatus {
    const targetModel = modelId ?? this.lastTurn?.model
    const activeContextWindow = targetModel ? this.catalog.contextWindowFor(targetModel) : undefined
    return {
      state: this.state,
      ...(this.lastError !== undefined ? { error: this.lastError } : {}),
      ...(this.preflight ? { binary: this.preflight.binary, version: this.preflight.version } : {}),
      home: this.home,
      account: this.accountInfo(),
      ...(activeContextWindow !== undefined ? { contextWindow: activeContextWindow } : {}),
      defaultEffort: this.host.config.defaultEffort,
      models: this.catalog.list().map((m) => {
        const contextWindow = this.catalog.contextWindowFor(m.id)
        return {
          ...m,
          efforts: this.catalog.effortsFor(m.id),
          fixedEffort: this.catalog.fixedEffort(m.id),
          ...(contextWindow !== undefined ? { contextWindow } : {}),
        }
      }),
      efforts: [...this.catalog.effortList()],
      liveSessions: [...this.conversations.values()].filter((c) => c.session !== undefined).length,
      activeTurns: [...this.conversations.values()].filter((c) => c.turn?.isActive).length,
      ...(this.lastTurn ? { lastTurn: this.lastTurn } : {}),
    }
  }

  async readQuota(force = false): Promise<QuotaSnapshot> {
    this.assertActive()
    const snapshot = await this.quota.read(force)
    return { ...snapshot, account: this.accountInfo() }
  }

  async ensureReady(): Promise<AcpProcess> {
    this.assertActive()
    this.processIdleMs = 0
    if (!this.sweeper) {
      this.lastSweepAtMs = this.monotonicNow()
      this.sweeper = setInterval(() => void this.sweep(), SWEEP_INTERVAL_MS)
      this.sweeper.unref?.()
    }
    if (!this.starting && this.process?.alive) return this.process
    this.starting ??= this.start().finally(() => {
      this.starting = undefined
    })
    const proc = await this.starting
    this.assertOwner(proc)
    return proc
  }

  async warmup(options: { force?: boolean; signal?: AbortSignal } = {}): Promise<void> {
    this.assertActive()
    options.signal?.throwIfAborted()
    if (this.warmupPromise) return abortable(this.warmupPromise, options.signal)
    this.notifyIf(this.catalog.syncBinaryFingerprint(this.currentBinaryFingerprint()))
    if (!options.force && this.catalog.isCurrent()) return
    const hadProcess = this.process?.alive === true || this.starting !== undefined
    this.warmupPromise = (async () => {
      let proc: AcpProcess | undefined
      try {
        proc = await this.ensureReady()
        this.assertOwner(proc)
        const result = await proc
          .newSession(
            { cwd: this.preflight?.workspace ?? this.home, mcpServers: [] },
            { onUpdate: () => undefined },
            120_000,
          )
          .catch((error: unknown) => {
            throw mapError(error)
          })
        try {
          this.assertOwner(proc)
          this.notifyIf(
            this.catalog.observe(
              result.configOptions,
              result.models?.availableModels,
              result._meta?.antigravity?.tier,
            ),
          )
        } finally {
          await this.closeAndCleanSession(proc, result.sessionId)
        }
      } finally {
        if (!hadProcess && proc) await this.stopIdleProcess(proc, { ignoreWarmup: true })
      }
    })().finally(() => {
      this.warmupPromise = undefined
    })
    return abortable(this.warmupPromise, options.signal)
  }

  async resetConversations(): Promise<void> {
    if (this.lifecycle !== 'active') return
    this.processIdleMs = 0
    const list = [...this.conversations.values()]
    for (const conv of list) this.dropTurn(conv, 'The Pi session changed.')
    await Promise.all(
      list.map((conv) =>
        this.withLock(conv.key, async () => {
          if (this.conversations.get(conv.key) !== conv) return
          await this.resetSession(conv)
          this.conversations.delete(conv.key)
        }),
      ),
    )
  }

  dispose(): Promise<void> {
    if (this.disposal) return this.disposal
    this.lifecycle = 'disposing'
    this.shutdown.abort(new LlmError('Antigravity provider was disposed', 'TRANSPORT'))
    this.stopSweeper()
    for (const conv of this.conversations.values()) {
      conv.turn?.abandon('The harness provider was unloaded.')
      this.clearSession(conv)
    }
    this.conversations.clear()
    this.tenants.clear()
    this.teardownProcess(this.process, { stop: true })
    this.disposal = (async () => {
      await this.starting?.catch(() => undefined)
      await this.warmupPromise?.catch(() => undefined)
      await this.bridge.close()
      this.state = 'idle'
      this.lifecycle = 'disposed'
    })()
    return this.disposal
  }

  settleConversation(conversationKey: string): void {
    const conv = this.conversations.get(conversationKey)
    if (conv) this.dropTurn(conv, 'The owning Pi run settled.')
  }

  async *stream(options: GenerateOptions): AsyncGenerator<StreamChunk> {
    if (options.signal?.aborted) {
      if (options.sessionId !== undefined) this.settleConversation(options.sessionId)
      yield ABORTED_CHUNK
      return
    }
    this.activeStreams++
    this.processIdleMs = 0
    try {
      const proc = await this.ensureReady()
      const key = options.sessionId ?? `anon-${randomBytes(6).toString('hex')}`
      const release = await this.mutex.acquire(key, this.shutdown.signal)
      let conv: Conversation | undefined
      try {
        this.assertActive()
        conv = await this.acquireConversation(key)
        this.assertOwner(proc, conv)
        conv.lastUsedMs = this.monotonicNow()
        conv.idleMs = 0
        const split = splitSystem(options)
        const tools = toBridgeTools(options.tools)
        conv.toolNames = new Set(tools.map((t) => t.name))
        const requestedEffort = asEffort(options.reasoningEffort) ?? this.host.config.defaultEffort

        if (options.signal?.aborted) {
          this.dropTurn(conv, 'The harness cancelled this request.')
          yield ABORTED_CHUNK
          return
        }

        if (conv.turn && conv.turn.pendingCallCount > 0) {
          const live = conv.session
          const resumedEffort = clampEffort(
            live?.configOptions ?? [],
            this.effectiveEffort(options.model, requestedEffort),
          )
          if (
            !live ||
            !this.historyPrefixIntact(conv, split.system, split.messages) ||
            live.model !== options.model ||
            live.effort !== resumedEffort
          ) {
            this.dropTurn(
              conv,
              'The conversation history or model selection changed; rebuilding the session from the harness history.',
            )
          } else {
            const resumed = this.deliverResults(conv, split.messages, proc, tools)
            this.assertActive()
            if (resumed) {
              conv.knownIds = split.messages.map((m) => m.id ?? '')
              yield* this.pump(conv, resumed, proc, options, resumedEffort)
              return
            }
            this.dropTurn(conv, 'The conversation history changed; the harness restarted this turn.')
          }
        } else if (conv.turn) {
          this.dropTurn(conv, 'Superseded by a newer request.')
        }

        const plan = this.plan(conv, split.system, split.messages)
        if (plan.rebuild) await this.resetSession(conv)
        this.assertOwner(proc, conv)
        let supplementalTools: readonly BridgeTool[] = []
        if (!conv.session) {
          conv.systemHash = digest(split.system)
          supplementalTools = await this.openSession(conv, tools, proc)
        }
        const session = this.requireSession(proc, conv)
        const effort = await this.select(
          conv,
          proc,
          options.model,
          this.effectiveEffort(options.model, requestedEffort),
        )
        this.assertOwner(proc, conv, session.sessionId)

        let blocks: AcpPromptBlock[]
        let preludes: AcpPromptBlock[][] = []
        if (plan.rebuild) {
          const prompts = openingPrompts(plan.history, plan.input, {
            system: split.system,
            supplementalTools,
          })
          blocks = prompts.at(-1)!
          preludes = prompts.slice(0, -1)
        } else {
          blocks = inputPrompt(plan.input)
          const toolDelta = consumeToolDelta(session, tools)
          if (toolDelta) blocks.unshift({ type: 'text', text: `${toolDelta}\n\n` })
        }

        for (const prelude of preludes) {
          if (options.signal?.aborted) break
          await this.runPrelude(conv, proc, prelude, options.signal)
        }
        if (preludes.length > 0 && options.signal?.aborted && this.owns(proc, conv, session.sessionId))
          conv.needsRebuild = true
        if (options.signal?.aborted) {
          this.dropTurn(conv, 'The harness cancelled this request.')
          yield ABORTED_CHUNK
          return
        }

        conv.knownIds = split.messages.map((m) => m.id ?? '')
        session.reportedToolCalls.clear()
        const turn = (conv.turn = new AcpTurn(randomBytes(6).toString('hex'), this.monotonicNow))
        this.startPrompt(conv, turn, proc, blocks)
        yield* this.pump(conv, turn, proc, options, effort)
      } finally {
        try {
          if (conv) {
            conv.inUse = false
            await this.afterStep(conv)
          }
        } finally {
          release()
        }
      }
    } finally {
      this.activeStreams--
      this.processIdleMs = 0
    }
  }

  private currentBinaryFingerprint(binary?: string): string | undefined {
    try {
      return binaryFingerprint(binary ?? resolveAgyBinary(this.host.config.command))
    } catch {
      return undefined
    }
  }

  private notifyIf(changed: boolean): void {
    if (changed) this.host.onModelsChanged()
  }

  private assertActive(): void {
    if (this.lifecycle !== 'active') throw this.shutdown.signal.reason
  }

  private owns(proc: AcpProcess, conv?: Conversation, sessionId?: string): boolean {
    return (
      this.lifecycle === 'active' &&
      this.process === proc &&
      proc.alive &&
      (!conv ||
        (this.conversations.get(conv.key) === conv &&
          (!sessionId || (conv.session?.process === proc && conv.session.sessionId === sessionId))))
    )
  }

  private assertOwner(proc: AcpProcess, conv?: Conversation, sessionId?: string): void {
    this.assertActive()
    if (!this.owns(proc, conv, sessionId))
      throw new LlmError('Conversation ownership changed', 'TRANSPORT')
  }

  private requireSession(proc: AcpProcess, conv: Conversation): LiveSession {
    const session = conv.session
    if (!session) throw new LlmError('Conversation ownership changed', 'TRANSPORT')
    this.assertOwner(proc, conv, session.sessionId)
    return session
  }

  private async withLock(key: string, fn: () => Promise<void>): Promise<void> {
    let release: () => void
    try {
      release = await this.mutex.acquire(key, this.shutdown.signal)
    } catch (error) {
      if (this.lifecycle !== 'active') return
      throw error
    }
    try {
      if (this.lifecycle !== 'active') return
      await fn()
    } finally {
      release()
    }
  }

  private teardownProcess(
    proc: AcpProcess | undefined,
    opts: { stop?: boolean; nextState?: RuntimeStatus['state']; error?: string } = {},
  ): void {
    if (!proc) return
    if (this.process === proc) {
      this.stopSweeper()
      this.process = undefined
      this.processIdleMs = 0
      if (opts.nextState && this.lifecycle === 'active') this.state = opts.nextState
      if (opts.error !== undefined) this.lastError = opts.error
    }
    if (opts.stop) proc.stop()
  }

  private markRebuildOnUnknownSession(
    error: unknown,
    proc: AcpProcess,
    conv: Conversation,
    sessionId: string,
  ): void {
    if (
      error instanceof JsonRpcRemoteError &&
      error.rpc.code === -32002 &&
      this.owns(proc, conv, sessionId)
    ) {
      conv.needsRebuild = true
    }
  }

  private accountInfo(): AccountInfo | undefined {
    const paths = [join(this.home, 'acp.log'), this.home]
    if (isDefaultPiAgyHome(this.home)) paths.push(...defaultAgyHomes())
    const email = this.readEmail(paths)
    const tier = this.catalog.tier()
    return email || tier ? { email, plan: tier?.name, tierId: tier?.id } : undefined
  }

  private harvestSessionTurnData(
    conv: Conversation,
    options: {
      sessionId?: string
      model?: string
      modelFloor?: number | null
      turn?: AcpTurn
      lastStepIdx?: number | null
      checkStepsError?: boolean
      ifChangedSince?: string
    } = {},
  ): HiddenTurnError | undefined {
    const sessionId = options.sessionId ?? conv.session?.sessionId
    if (this.lifecycle !== 'active' || !sessionId) return undefined
    const model = options.model ?? conv.session?.model
    const modelFloor = options.modelFloor !== undefined ? options.modelFloor : (conv.session?.metaFloorIdx ?? null)
    const data = readSessionTurnData(this.home, sessionId, {
      metaFloorIdx: model ? modelFloor : null,
      turnMetaFloorIdx: options.turn?.metaFloorIdx ?? null,
      lastStepIdx: options.lastStepIdx,
      checkStepsError: options.checkStepsError,
      ifChangedSince: options.ifChangedSince,
    })
    if (!data) return undefined
    if (conv.session?.sessionId === sessionId) conv.session.lastDbStamp = data.stamp
    if (data.unchanged) return undefined
    if (options.turn && data.estimatedTokensUsed !== undefined)
      options.turn.estimatedContextTokens = data.estimatedTokensUsed
    if (model) this.notifyIf(this.catalog.observeContextWindow(model, data.maxContextTokens))
    return data.hiddenError
  }

  private async runPromptSegment(
    conv: Conversation,
    turn: AcpTurn,
    proc: AcpProcess,
    sessionId: string,
    model: string | undefined,
    modelFloor: number | null,
    blocks: AcpPromptBlock[],
  ): Promise<AcpPromptResult> {
    const cursors = readSessionCursors(this.home, sessionId)
    turn.metaFloorIdx =
      modelFloor === null || cursors === null ? null : Math.max(modelFloor, cursors.nextMetaIdx)
    turn.lastStepIdx = cursors?.lastStepIdx ?? null
    turn.estimatedContextTokens = undefined
    let harvested = false
    try {
      const result = await proc.prompt(sessionId, blocks)
      harvested = true
      const hiddenError = this.harvestSessionTurnData(conv, {
        sessionId,
        model,
        modelFloor,
        turn,
        lastStepIdx: turn.lastStepIdx,
        checkStepsError: result.stopReason === 'end_turn' || result.stopReason === 'refusal',
      })
      if (hiddenError) {
        if (hiddenError.needsRebuild) conv.needsRebuild = true
        throw new LlmError(hiddenError.message, hiddenError.code)
      }
      return result
    } catch (error) {
      this.markRebuildOnUnknownSession(error, proc, conv, sessionId)
      if (!harvested) {
        this.harvestSessionTurnData(conv, {
          sessionId,
          model,
          modelFloor,
          turn,
          checkStepsError: false,
        })
      }
      throw error
    }
  }

  private async acquireConversation(key: string): Promise<Conversation> {
    this.assertActive()
    const touch = (c: Conversation) => {
      c.inUse = true
      c.lastUsedMs = this.monotonicNow()
      c.idleMs = 0
      return c
    }
    const existing = this.conversations.get(key)
    if (existing) return touch(existing)

    const unlock = await this.mutex.acquire(CAPACITY_KEY, this.shutdown.signal)
    try {
      this.assertActive()
      const again = this.conversations.get(key)
      if (again) return touch(again)
      const max = Math.max(1, this.host.config.maxLiveSessions)
      if (this.conversations.size >= max) {
        const idle = [...this.conversations.values()]
          .filter((c) => this.isIdle(c))
          .sort((a, b) => a.lastUsedMs - b.lastUsedMs)
        while (this.conversations.size >= max && idle.length > 0) {
          const victim = idle.shift()!
          this.conversations.delete(victim.key)
          await this.resetSession(victim)
          this.assertActive()
        }
      }
      if (this.conversations.size >= max)
        throw new LlmError(`CAPACITY_EXCEEDED: maxLiveSessions (${max}) reached`, 'RATE_LIMIT')
      const conv: Conversation = {
        key,
        session: undefined,
        systemHash: undefined,
        toolNames: new Set(),
        inUse: true,
        knownIds: undefined,
        issuedIds: new Set(),
        turn: undefined,
        needsRebuild: false,
        lastUsedMs: this.monotonicNow(),
        idleMs: 0,
      }
      this.conversations.set(key, conv)
      return conv
    } finally {
      unlock()
    }
  }

  private async start(): Promise<AcpProcess> {
    this.state = 'starting'
    let proc: AcpProcess | undefined
    try {
      const preflight = await abortable(this.runPreflight(), this.shutdown.signal)
      this.assertActive()
      await this.bridge.start()
      this.assertActive()
      proc = new AcpProcess({
        argv: [
          preflight.binary,
          'acp',
          '--gemini-dir',
          preflight.home,
          '--app-data-dir',
          'agy',
          '--agent',
          BRIDGE_AGENT,
          '--process-per-session',
          '--disable-telemetry',
          '--log-file',
          preflight.logFile,
        ],
        cwd: preflight.workspace,
        spawn: this.host.spawnAcp,
        clientName: 'pi-agy-acp',
        clientVersion: VERSION,
        log: (message) => this.host.log.warn(message),
      })
      this.process = proc
      const started = proc
      proc.onExit((error) => this.onProcessExit(started, error))
      const init = await proc.start(120_000)
      this.assertOwner(proc)
      const agentVersion = init?.agentInfo?.version
      if (typeof agentVersion === 'string' && agentVersion.trim())
        assertSupportedAgyVersion(agentVersion, preflight.binary)
      this.notifyIf(
        this.catalog.observeImageSupport(init?.agentCapabilities?.promptCapabilities?.image),
      )
      this.state = 'ready'
      this.lastError = undefined
      return proc
    } catch (error) {
      this.teardownProcess(proc, { stop: true })
      if (this.lifecycle !== 'active') throw this.shutdown.signal.reason
      await this.bridge.close()
      this.assertActive()
      this.stopSweeper()
      this.state = 'error'
      this.lastError = error instanceof Error ? error.message : String(error)
      throw mapError(error)
    }
  }

  private runPreflight(): Promise<PreflightResult> {
    const warn = (message: string) => this.host.log.warn(message)
    if (this.preflight) {
      prepareHome(this.home, undefined, undefined, warn)
      return Promise.resolve(this.preflight)
    }
    this.preflightPromise ??= (async () => {
      const binary = resolveAgyBinary(this.host.config.command)
      this.notifyIf(this.catalog.syncBinaryFingerprint(binaryFingerprint(binary)))
      const version = await readVersion(binary, this.host.runCommand)
      this.assertActive()
      assertSupportedAgyVersion(version, binary)
      const workspace = prepareHome(this.home, undefined, undefined, warn)
      this.preflight = {
        binary,
        version,
        home: this.home,
        workspace,
        logFile: join(this.home, 'acp.log'),
      }
      return this.preflight
    })().finally(() => {
      this.preflightPromise = undefined
    })
    return this.preflightPromise
  }

  private onProcessExit(proc: AcpProcess, error: Error): void {
    const current = this.process === proc
    if (current) {
      this.teardownProcess(proc, {
        nextState: 'error',
        error: error.message,
      })
      if (!this.starting) void this.bridge.close()
      if (this.lifecycle === 'active') this.host.log.warn(`runtime: ${error.message}`)
    }
    for (const conv of this.conversations.values()) {
      if (conv.session?.process !== proc) continue
      conv.turn?.fail(new LlmError(`Antigravity ACP process exited: ${error.message}`, 'TRANSPORT'))
      conv.turn = undefined
      this.clearSession(conv)
      conv.needsRebuild = true
    }
  }

  private async openSession(
    conv: Conversation,
    tools: readonly BridgeTool[],
    proc: AcpProcess,
  ): Promise<readonly BridgeTool[]> {
    this.assertOwner(proc, conv)
    try {
      syncOAuthToken(this.home)
    } catch (error) {
      this.host.log.warn(
        `runtime: OAuth token sync skipped: ${error instanceof Error ? error.message : String(error)}`,
      )
    }
    this.clearSession(conv)
    const compacted = tools.map(compactBridgeTool)
    const supplementalTools = tools.filter((raw, i) => compacted[i] !== raw)
    const advertisedToolDigests = new Map(tools.map((t) => [t.name, digest(t)]))
    const tenantKey = randomBytes(16).toString('hex')
    const secret = randomBytes(24).toString('hex')
    this.tenants.set(tenantKey, { conv, secret, advertisedTools: compacted })

    const listener = {
      onUpdate: (update: AcpSessionUpdate) => {
        const session = conv.session
        if (!this.owns(proc, conv) || session?.tenantKey !== tenantKey) return
        if (update.sessionUpdate === 'config_option_update' && Array.isArray(update.configOptions)) {
          session.configOptions = update.configOptions
          this.notifyIf(this.catalog.observe(update.configOptions))
        }
        if (recordReportedToolCall(session, update) === 'conflict') {
          this.host.log.warn(
            `runtime: agent reported conflicting identity for tool call ${String(update.toolCallId)}`,
          )
        }
        conv.turn?.onUpdate(update)
        if (update.sessionUpdate === 'usage_update') {
          const hasWindow = session.model !== undefined && this.catalog.contextWindowFor(session.model) !== undefined
          const hasUsed = typeof update.used === 'number' && Number.isFinite(update.used) && update.used > 0
          if (!(hasWindow && hasUsed)) {
            this.harvestSessionTurnData(conv, { turn: conv.turn, ifChangedSince: session.lastDbStamp })
          }
        }
      },
      onPermission: (request: AcpPermissionRequest): AcpPermissionOutcome => {
        if (!this.owns(proc, conv) || conv.session?.tenantKey !== tenantKey)
          return { outcome: 'cancelled' }
        const decision = decidePermission(request, {
          sessionId: conv.session.sessionId,
          turnActive: conv.turn?.isActive === true,
          reportedToolCalls: conv.session.reportedToolCalls,
          advertisedTools: conv.session.advertisedToolDigests,
          hasHandshake: this.bridge.hasHandshake(conv.session.tenantKey),
        })
        if (decision.refusalReason) {
          this.host.log.warn(
            `runtime: refused permission request (${decision.refusalReason}): ${request.toolCall?.title || request.toolCall?.name || 'unknown'}`,
          )
        }
        return decision.outcome
      },
    }

    try {
      const result = await proc.newSession(
        {
          cwd: this.preflight?.workspace ?? this.home,
          mcpServers: [
            {
              type: 'http',
              name: MCP_SERVER_NAME,
              url: `${this.bridge.url}/${tenantKey}`,
              headers: [{ name: 'Authorization', value: `Bearer ${secret}` }],
            },
          ],
          _meta: { antigravity: { systemPrompt: { append: bridgeSystemPrompt() } } },
        },
        listener,
        120_000,
      )
      if (!this.owns(proc, conv)) {
        this.tenants.delete(tenantKey)
        this.bridge.forgetTenant(tenantKey)
        await this.closeAndCleanSession(proc, result.sessionId)
        this.assertActive()
        throw new LlmError('Conversation ownership changed', 'TRANSPORT')
      }
      conv.session = {
        sessionId: result.sessionId,
        process: proc,
        tenantKey,
        configOptions: result.configOptions ?? [],
        advertisedToolDigests,
        knownTools: new Map(advertisedToolDigests),
        reportedToolCalls: new Map(),
        model: undefined,
        effort: undefined,
        metaFloorIdx: 0,
      }
      conv.needsRebuild = false
      conv.issuedIds.clear()
      this.notifyIf(
        this.catalog.observe(
          result.configOptions,
          result.models?.availableModels,
          result._meta?.antigravity?.tier,
        ),
      )
      return supplementalTools
    } catch (error) {
      this.tenants.delete(tenantKey)
      this.bridge.forgetTenant(tenantKey)
      this.clearSession(conv)
      throw mapError(error)
    }
  }

  private authorizeTenant(tenantKey: string | undefined, bearerToken: string | undefined): boolean {
    if (!tenantKey || !bearerToken) return false
    const secret = this.tenants.get(tenantKey)?.secret
    if (!secret) return false
    const left = Buffer.from(bearerToken, 'utf8')
    const right = Buffer.from(secret, 'utf8')
    if (left.length !== right.length) {
      timingSafeEqual(left, left)
      return false
    }
    return timingSafeEqual(left, right)
  }

  private async select(
    conv: Conversation,
    proc: AcpProcess,
    model: string,
    effort: Effort,
  ): Promise<Effort> {
    const session = this.requireSession(proc, conv)
    const { sessionId } = session
    const modelOption = findConfigOption(session.configOptions, 'model')
    const modelValues = modelOption?.options ? flattenConfigOptions(modelOption.options) : undefined
    if (modelValues && !modelValues.some((o) => o.value === model)) {
      throw new LlmError(
        `Antigravity does not offer model "${model}" to this account; available: ${modelValues.map((o) => o.value).join(', ')}`,
        'UNKNOWN_MODEL',
      )
    }
    const switchedModel = session.model !== undefined && session.model !== model
    const previousFloor = session.metaFloorIdx
    if (switchedModel) {
      this.harvestSessionTurnData(conv)
      session.metaFloorIdx = null
      session.lastDbStamp = undefined
    }
    if (session.model !== model && modelOption?.currentValue !== model) {
      await this.applyConfigOption(conv, proc, session, modelOption?.id ?? 'model', model)
    }
    if (switchedModel) {
      const cursors = readSessionCursors(this.home, sessionId)
      session.metaFloorIdx =
        previousFloor === null || cursors === null ? null : Math.max(previousFloor, cursors.nextMetaIdx)
      session.lastDbStamp = undefined
    }
    session.model = model

    const levelOption = findConfigOption(session.configOptions, 'thought_level')
    const offered = offeredEffortsFrom(levelOption)
    const targetEffort = clampEffort(session.configOptions, effort)
    if (
      this.catalog.supportsEffortSelection(model) &&
      levelOption &&
      (!offered || offered.length > 0) &&
      session.effort !== targetEffort &&
      levelOption.currentValue !== targetEffort
    ) {
      await this.applyConfigOption(conv, proc, session, levelOption.id, targetEffort)
    }
    session.effort = targetEffort
    return targetEffort
  }

  private async applyConfigOption(
    conv: Conversation,
    proc: AcpProcess,
    session: LiveSession,
    optionId: string,
    value: string,
  ): Promise<void> {
    const configOptions = await proc
      .setConfigOption(session.sessionId, optionId, value)
      .catch((error: unknown) => {
        this.markRebuildOnUnknownSession(error, proc, conv, session.sessionId)
        throw mapError(error)
      })
    this.assertOwner(proc, conv, session.sessionId)
    session.configOptions = configOptions
    this.notifyIf(this.catalog.observe(configOptions))
  }

  private plan(
    conv: Conversation,
    system: string,
    messages: readonly RequestMessage[],
  ): { rebuild: boolean; history: readonly RequestMessage[]; input: readonly RequestMessage[] } {
    if (conv.session && !conv.needsRebuild && this.historyPrefixIntact(conv, system, messages)) {
      let rest = messages.slice(conv.knownIds!.length)
      let skip = 0
      while (skip < rest.length && this.isOwn(conv.issuedIds, rest[skip]!)) skip++
      rest = rest.slice(skip)
      if (rest.length > 0 && rest.every((m) => m.role === 'user' || m.role === 'system'))
        return { rebuild: false, history: [], input: rest }
    }
    let cut = messages.length
    while (cut > 0 && (messages[cut - 1]?.role === 'user' || messages[cut - 1]?.role === 'system'))
      cut--
    return { rebuild: true, history: messages.slice(0, cut), input: messages.slice(cut) }
  }

  private historyPrefixIntact(
    conv: Conversation,
    system: string,
    messages: readonly RequestMessage[],
  ): boolean {
    return (
      conv.knownIds !== undefined &&
      conv.systemHash === digest(system) &&
      conv.knownIds.length <= messages.length &&
      conv.knownIds.every((id, i) => messages[i]?.id === id)
    )
  }

  private isOwn(issuedIds: ReadonlySet<string>, m: RequestMessage): boolean {
    if (m.role === 'assistant')
      return m.source.kind === 'model' && m.source.provider === this.host.config.provider
    return m.role === 'tool' && issuedIds.has(m.toolCallId)
  }

  private async closeAndCleanSession(proc: AcpProcess, sessionId: string): Promise<void> {
    try {
      await proc.closeSession(sessionId)
    } finally {
      removeSessionArtifacts(this.home, sessionId)
    }
  }

  private async resetSession(conv: Conversation): Promise<void> {
    const session = conv.session
    let closing: Promise<void> | undefined
    if (session) {
      this.harvestSessionTurnData(conv, { ifChangedSince: session.lastDbStamp })
      closing = this.closeAndCleanSession(session.process, session.sessionId)
    }
    this.clearSession(conv)
    conv.knownIds = undefined
    conv.needsRebuild = false
    await closing
  }

  private clearSession(conv: Conversation): void {
    const session = conv.session
    conv.session = undefined
    if (!session) return
    this.tenants.delete(session.tenantKey)
    this.bridge.forgetTenant(session.tenantKey)
  }

  private async runPrelude(
    conv: Conversation,
    proc: AcpProcess,
    blocks: AcpPromptBlock[],
    signal: AbortSignal | undefined,
  ): Promise<void> {
    const session = this.requireSession(proc, conv)
    if (signal?.aborted) {
      conv.needsRebuild = true
      return
    }
    const cancel = () => proc.cancel(session.sessionId)
    signal?.addEventListener('abort', cancel, { once: true })
    try {
      const result = await this.runPromptSegment(
        conv,
        new AcpTurn(`prelude-${randomBytes(4).toString('hex')}`, this.monotonicNow),
        proc,
        session.sessionId,
        session.model,
        session.metaFloorIdx,
        blocks,
      )
      if ((result.stopReason === 'cancelled' || signal?.aborted) && this.owns(proc, conv, session.sessionId))
        conv.needsRebuild = true
    } catch (error) {
      if (this.owns(proc, conv, session.sessionId)) conv.needsRebuild = true
      throw mapError(error)
    } finally {
      signal?.removeEventListener('abort', cancel)
    }
    this.assertOwner(proc, conv, session.sessionId)
  }

  private startPrompt(
    conv: Conversation,
    turn: AcpTurn,
    proc: AcpProcess,
    blocks: AcpPromptBlock[],
  ): void {
    try {
      const session = this.requireSession(proc, conv)
      turn.bindPrompt(
        this.runPromptSegment(
          conv,
          turn,
          proc,
          session.sessionId,
          session.model,
          session.metaFloorIdx,
          blocks,
        ),
        { mapError },
      )
    } catch (error) {
      turn.fail(mapError(error))
    }
  }

  private async *pump(
    conv: Conversation,
    turn: AcpTurn,
    proc: AcpProcess,
    options: GenerateOptions,
    effort: Effort,
  ): AsyncGenerator<StreamChunk> {
    const sessionId = conv.session?.sessionId
    const metaFloorIdx = conv.session?.metaFloorIdx ?? null
    let finishKind: string | undefined
    let drained = false
    const cancel = () => {
      if (conv.turn === turn) this.dropTurn(conv, 'The harness cancelled this request.')
    }
    turn.releaseSignal?.()
    turn.releaseSignal = undefined
    if (options.signal) {
      const sig = options.signal
      sig.addEventListener('abort', cancel, { once: true })
      turn.releaseSignal = () => sig.removeEventListener('abort', cancel)
      if (sig.aborted) cancel()
    }
    const signal = options.signal
      ? AbortSignal.any([options.signal, turn.cancellation.signal])
      : turn.cancellation.signal

    try {
      for await (const emitted of pumpStep(
        turn,
        {
          parkSettleMs: this.host.config.parkSettleMs,
          maxContinuations: this.host.config.longDecodeContinuations,
          continuePrompt: () =>
            sessionId
              ? this.runPromptSegment(conv, turn, proc, sessionId, options.model, metaFloorIdx, [
                  { type: 'text', text: CONTINUE_PROMPT },
                ])
              : Promise.reject(new LlmError('Conversation ownership changed', 'TRANSPORT')),
          cancel: () => {
            if (conv.turn === turn && sessionId) proc.cancel(sessionId)
          },
        },
        signal,
      )) {
        const chunk = turn.guard(signal) ?? emitted
        if (chunk.type === 'block-end' && chunk.block.type === 'tool-call')
          conv.issuedIds.add(chunk.block.id)
        if (chunk.type === 'finish') finishKind = chunk.reason.kind
        yield chunk
        if (chunk.type === 'finish' && chunk.reason.kind === 'aborted') break
      }
      const interrupted = turn.guard(signal)
      if (interrupted && finishKind !== 'aborted') {
        finishKind = 'aborted'
        yield interrupted
      }
      drained = true
    } catch (error) {
      finishKind = 'error'
      throw mapError(error)
    } finally {
      if (
        finishKind === 'aborted' ||
        finishKind === 'error' ||
        (finishKind === 'tool-calls' && this.catalog.contextWindowFor(options.model) === undefined)
      ) {
        this.harvestSessionTurnData(conv, {
          sessionId,
          model: options.model,
          modelFloor: metaFloorIdx,
          ifChangedSince: conv.session?.lastDbStamp,
        })
      }
      if (!(drained && finishKind === 'tool-calls' && !signal.aborted && conv.turn === turn)) {
        this.lastTurn = {
          model: options.model,
          effort,
          steps: turn.toolSteps + turn.continuations + 1,
          usage: turn.usage,
          outcome:
            finishKind === 'error' ? 'error' : signal.aborted ? 'aborted' : !drained ? 'error' : 'completed',
          durationMs: Math.max(0, this.monotonicNow() - turn.startedAtMs),
          retryNotices: turn.retryNotices,
          at: new Date().toISOString(),
        }
        if (conv.turn === turn) {
          if (!drained || finishKind === 'aborted' || finishKind === 'error') {
            this.dropTurn(conv, 'The harness ended this request.')
          } else {
            turn.complete()
            conv.session?.reportedToolCalls.clear()
            conv.turn = undefined
          }
        }
        if (finishKind === 'aborted' || !drained) {
          await waitWithTimeout(turn.promptSettled, 5_000)
        }
      }
    }
  }

  private deliverResults(
    conv: Conversation,
    messages: readonly RequestMessage[],
    proc: AcpProcess,
    tools: readonly BridgeTool[],
  ): AcpTurn | undefined {
    const session = this.requireSession(proc, conv)
    const turn = conv.turn!
    const results = new Map<string, Extract<RequestMessage, { role: 'tool' }>>()
    let last = -1
    messages.forEach((m, i) => {
      if (m.role === 'tool' && turn.isPendingCall(m.toolCallId)) {
        results.set(m.toolCallId, m)
        last = Math.max(last, i)
      }
    })
    if (results.size !== turn.pendingCallCount) return undefined
    const extras = messages.slice(last + 1)
    if (extras.some((m) => m.role === 'assistant' || m.role === 'tool')) return undefined
    const suffix = [
      consumeToolDelta(session, tools),
      extras.length > 0 ? renderTranscript(extras) : '',
    ]
      .filter(Boolean)
      .join('\n\n')
    const bridgeResults = new Map<string, BridgeToolResult>(
      [...results].map(([id, m]) => [id, toBridgeResult(m.content, m.isError === true)]),
    )
    const delivery = turn.deliverToolResults(bridgeResults, suffix)
    if (!delivery.resumed) {
      const transcript = renderTranscript(delivery.pending.map((c) => results.get(c.id)!))
      turn.complete('The agent ended the tool-waiting prompt.')
      session.reportedToolCalls.clear()
      const next = (conv.turn = new AcpTurn(randomBytes(6).toString('hex'), this.monotonicNow))
      this.startPrompt(conv, next, proc, [
        {
          type: 'text',
          text: `${transcript}${delivery.suffix ? `\n\n${delivery.suffix}` : ''}\n\nContinue the task with these tool results.`,
        },
      ])
      return next
    }
    return turn
  }

  private dropTurn(conv: Conversation, reason: string): void {
    const turn = conv.turn
    if (!turn) return
    if (turn.isActive && conv.session) conv.session.process.cancel(conv.session.sessionId)
    conv.turn = undefined
    turn.abandon(reason)
    conv.needsRebuild = true
    conv.session?.reportedToolCalls.clear()
  }

  private isIdle(conv: Conversation): boolean {
    return conv.turn === undefined && !conv.inUse
  }

  private async afterStep(conv: Conversation): Promise<void> {
    conv.lastUsedMs = this.monotonicNow()
    conv.idleMs = 0
    this.processIdleMs = 0
    if (!this.isIdle(conv)) return
    if (conv.key.startsWith('anon-')) {
      await this.resetSession(conv)
      this.conversations.delete(conv.key)
    } else if (!conv.session && this.conversations.get(conv.key) === conv) {
      this.conversations.delete(conv.key)
    }
  }

  private listTools(tenantKey: string | undefined): BridgeTool[] {
    const binding = tenantKey ? this.tenants.get(tenantKey) : undefined
    return binding ? [...binding.advertisedTools, AWAIT_TOOL, CALL_TOOL] : []
  }

  private async callTool(request: BridgeCallRequest): Promise<BridgeToolResult> {
    const conv = request.tenantKey ? this.tenants.get(request.tenantKey)?.conv : undefined
    if (!conv) return toolError('No harness turn is waiting for this tool call.')
    if (request.acpSessionId !== undefined && request.acpSessionId !== conv.session?.sessionId)
      return toolError('Tenant session mismatch.')
    const turn = conv.turn
    if (!turn?.isActive) return toolError('No harness turn is waiting for this tool call.')
    const relayAfterMs =
      this.host.relayAfterMs ?? this.host.config.relayAfterMs ?? DEFAULT_CONFIG.relayAfterMs

    if (request.name === AWAIT_TOOL_NAME) {
      const callId = typeof request.arguments.call_id === 'string' ? request.arguments.call_id : ''
      return (
        turn.awaitRelayedCall(callId, relayAfterMs, request.signal, request.commit) ??
        toolError(`Unknown harness call id ${callId}.`)
      )
    }
    let { name, arguments: args } = request
    if (name === CALL_TOOL_NAME) {
      const raw = typeof request.arguments.name === 'string' ? request.arguments.name.trim() : ''
      name = raw.startsWith(AGENT_TOOL_PREFIX) ? raw.slice(AGENT_TOOL_PREFIX.length) : raw
      args = isRecord(request.arguments.arguments) ? request.arguments.arguments : {}
    }
    if (!conv.toolNames.has(name)) return toolError(`The harness has no tool named ${name}.`)
    return turn.invokeTool(name, args, relayAfterMs, request.signal, request.commit)
  }

  private stopSweeper(): void {
    if (this.sweeper) {
      clearInterval(this.sweeper)
      this.sweeper = undefined
    }
  }

  private async stopIdleProcess(
    proc: AcpProcess,
    options: { ignoreWarmup?: boolean } = {},
  ): Promise<void> {
    const hasLive = [...this.conversations.values()].some(
      (c) => c.session !== undefined || !this.isIdle(c),
    )
    if (
      this.process !== proc ||
      this.lifecycle !== 'active' ||
      this.starting ||
      this.activeStreams > 0 ||
      (!options.ignoreWarmup && this.warmupPromise) ||
      hasLive
    )
      return
    this.teardownProcess(proc, { stop: true, nextState: 'idle' })
    await this.bridge.close()
  }

  private sweep(): Promise<void> {
    const ttl = this.host.config.idleSessionTtlMs
    const now = this.monotonicNow()
    const slice = Math.min(Math.max(0, now - this.lastSweepAtMs), SWEEP_INTERVAL_MS * 2)
    this.lastSweepAtMs = now
    let allIdle = this.activeStreams === 0 && !this.warmupPromise && !this.starting
    const evictions: Promise<void>[] = []
    for (const conv of [...this.conversations.values()]) {
      if (!this.isIdle(conv)) {
        allIdle = false
        continue
      }
      conv.idleMs += slice
      if (conv.idleMs > ttl) {
        evictions.push(
          this.withLock(conv.key, async () => {
            if (this.conversations.get(conv.key) !== conv || !this.isIdle(conv) || conv.idleMs <= ttl)
              return
            conv.inUse = true
            try {
              await this.resetSession(conv)
              if (this.conversations.get(conv.key) === conv) this.conversations.delete(conv.key)
            } finally {
              conv.inUse = false
            }
          }).catch((error: unknown) => {
            this.host.log.warn(
              `runtime: session sweep cleanup failed: ${error instanceof Error ? error.message : String(error)}`,
            )
          }),
        )
      }
    }
    const settled = evictions.length ? Promise.allSettled(evictions).then(() => undefined) : Promise.resolve()
    if (!allIdle || !this.process?.alive) {
      this.processIdleMs = 0
      return settled
    }
    this.processIdleMs += slice
    if (this.processIdleMs > ttl) {
      const proc = this.process
      return settled.then(() => this.stopIdleProcess(proc))
    }
    return settled
  }
}

function clampEffort(configOptions: readonly AcpConfigOption[], effort: Effort): Effort {
  const offered = offeredEffortsFrom(findConfigOption(configOptions, 'thought_level'))
  return offered && offered.length > 0 && !offered.includes(effort)
    ? nearestEffort(effort, offered)
    : effort
}

function toBridgeResult(content: readonly ContentBlock[], isError: boolean): BridgeToolResult {
  const items: BridgeContent[] = []
  for (const b of content) {
    if (b.type === 'text' && b.text) items.push({ type: 'text', text: b.text })
    else if (b.type === 'image') items.push({ type: 'image', data: b.data, mimeType: b.mimeType })
  }
  if (items.length === 0) items.push({ type: 'text', text: '(no output)' })
  return { content: items, ...(isError ? { isError: true } : {}) }
}

async function waitWithTimeout(promise: Promise<void>, ms: number): Promise<void> {
  let timer: ReturnType<typeof setTimeout> | undefined
  try {
    await Promise.race([promise, new Promise<void>((r) => (timer = setTimeout(r, ms)))])
  } finally {
    clearTimeout(timer)
  }
}

const toolError = (text: string): BridgeToolResult => ({
  content: [{ type: 'text', text }],
  isError: true,
})

export function mapError(error: unknown): Error {
  if (error instanceof LlmError) return error
  const message = error instanceof Error ? error.message : String(error)
  const opts = { cause: error }
  if (error instanceof JsonRpcClosedError)
    return new LlmError(`Antigravity ACP link closed: ${message}`, 'TRANSPORT', opts)
  if (AUTH_RE.test(message)) {
    return new LlmError(
      `Antigravity requires sign-in: run \`agy\` once in a terminal or \`agy acp --login\` for headless/SSH setups (${message})`,
      'AUTH',
      opts,
    )
  }
  if (/timeout|timed out|deadline/i.test(message)) return new LlmError(message, 'TIMEOUT', opts)
  if (CONTEXT_WINDOW_RE.test(message)) return new LlmError(message, 'CONTEXT_WINDOW_EXCEEDED', opts)
  if (isExplicitQuotaError(message)) return new LlmError(message, 'QUOTA', opts)
  if (RATE_LIMIT_RE.test(message)) return new LlmError(message, 'RATE_LIMIT', opts)
  if (INVALID_ARGUMENT_RE.test(message)) return new LlmError(message, 'INVALID_REQUEST', opts)
  if (PERMISSION_DENIED_RE.test(message) || error instanceof JsonRpcRemoteError)
    return new LlmError(`Antigravity: ${message}`, 'SERVER', opts)
  return new LlmError(message, 'TRANSPORT', opts)
}
