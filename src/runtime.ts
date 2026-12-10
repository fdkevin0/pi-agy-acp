import { randomBytes } from 'node:crypto'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import {
  AcpProcess, JsonRpcClosedError, JsonRpcRemoteError, type AcpConfigOption, type AcpPermissionOutcome,
  type AcpPermissionRequest, type AcpPromptResult, type AcpSessionUpdate, type AcpSpawner,
} from './acp-process.ts'
import { findConfigOption, flattenConfigOptions, ModelCatalog, nearestEffort, offeredEffortsFrom } from './catalog.ts'
import {
  bridgeSystemPrompt, inputPrompt, openingPrompts, renderTranscript, splitSystem, type AcpPromptBlock,
} from './history.ts'
import {
  assertSupportedAgyVersion, binaryFingerprint, BRIDGE_AGENT, defaultAgyHomes, defaultHome,
  isDefaultPiAgyHome, prepareHome, readVersion, resolveAgyBinary, syncOAuthToken, type CommandRunner,
} from './host.ts'
import {
  AGENT_TOOL_PREFIX, AWAIT_TOOL_NAME, CALL_TOOL_NAME, compactBridgeTool, consumeToolDelta, decidePermission,
  MCP_SERVER_NAME, McpBridge, recordReportedToolCall, toBridgeTools,
  type BridgeCallRequest, type BridgeContent, type BridgeTool, type BridgeToolResult, type ReportedToolCall,
} from './mcp-bridge.ts'
import type { TurnChunk } from './pi-stream.ts'
import { createEmailCache, QuotaReader, type AccountInfo, type QuotaSnapshot } from './quota.ts'
import {
  classifyErrorText, readSessionCursors, readSessionTurnData, removeSessionArtifacts, type HiddenTurnError,
} from './session-db.ts'
import { ABORTED_CHUNK, AcpTurn, pumpStep, textResult } from './turn.ts'
import {
  abortable, asEffort, DEFAULT_CONFIG, digest, isRecord, KeyedMutex, LlmError, VERSION,
  type Config, type ContentBlock, type Effort, type GenerateOptions, type RequestMessage,
} from './util.ts'

export interface RuntimeHost {
  config: Config; spawnAcp: AcpSpawner; runCommand: CommandRunner
  log: { info(message: string): void; warn(message: string): void }; onModelsChanged(): void
  relayAfterMs?: number; quotaNow?: () => number; monotonicNow?: () => number
}
export interface RuntimeStatus {
  state: 'idle' | 'starting' | 'ready' | 'error'; error?: string; binary?: string; version?: string; home: string
  account?: AccountInfo; contextWindow?: number; defaultEffort: Effort
  models: { id: string; name: string; efforts: readonly Effort[]; fixedEffort?: Effort; contextWindow?: number }[]
  efforts: string[]; liveSessions: number; activeTurns: number
  lastTurn?: {
    model: string; effort: string; steps: number; outcome: 'completed' | 'aborted' | 'error'
    durationMs: number; retryNotices: number; usage?: AcpPromptResult['usage']; at: string
  }
}

interface Preflight { binary: string; version: string; home: string; workspace: string; logFile: string }
interface SessionRef { sessionId: string; model?: string; metaFloorIdx: number | null }
interface LiveSession extends SessionRef {
  readonly process: AcpProcess; readonly tenantKey: string; configOptions: AcpConfigOption[]
  readonly advertisedToolDigests: ReadonlyMap<string, string>; readonly knownTools: Map<string, string>
  readonly reportedToolCalls: Map<string, ReportedToolCall>; effort: Effort | undefined; lastDbStamp?: string
}
interface Conversation {
  readonly key: string; session: LiveSession | undefined; systemHash: string | undefined; toolNames: Set<string>
  inUse: boolean; knownIds: string[] | undefined; issuedIds: Set<string>; turn: AcpTurn | undefined
  needsRebuild: boolean; lastUsedMs: number; idleMs: number
}

const CONTINUE_PROMPT = 'Continue exactly where your previous output stopped. Do not repeat any earlier text.'
const SWEEP_INTERVAL_MS = 60_000
const CAPACITY_KEY = '__capacity__'
const errMsg = (e: unknown) => (e instanceof Error ? e.message : String(e))
const ownershipError = () => new LlmError('Conversation ownership changed', 'TRANSPORT')

export class AntigravityRuntime {
  readonly bridge: McpBridge; readonly catalog: ModelCatalog; readonly quota: QuotaReader
  private readonly home: string; private readonly host: RuntimeHost; private readonly monotonicNow: () => number
  private readonly conversations = new Map<string, Conversation>()
  private readonly mutex = new KeyedMutex(); private readonly shutdown = new AbortController()
  private readonly readEmail: (paths: readonly string[]) => string | undefined
  private process: AcpProcess | undefined; private starting: Promise<AcpProcess> | undefined
  private preflight: Preflight | undefined; private preflightPromise: Promise<Preflight> | undefined
  private warmupPromise: Promise<void> | undefined; private state: RuntimeStatus['state'] = 'idle'
  private lastError: string | undefined; private sweeper: ReturnType<typeof setInterval> | undefined
  private lastSweepAtMs: number; private activeStreams = 0; private processIdleMs = 0
  private lastTurn: RuntimeStatus['lastTurn']; private disposal: Promise<void> | undefined

  constructor(host: RuntimeHost) {
    this.host = host
    this.monotonicNow = host.monotonicNow ?? (() => performance.now())
    this.readEmail = createEmailCache(this.monotonicNow)
    this.lastSweepAtMs = this.monotonicNow()
    this.home = host.config.home || defaultHome()
    this.catalog = new ModelCatalog(join(this.home, 'catalog.json'), this.binaryFp())
    this.bridge = new McpBridge({ keepAliveMs: host.config.keepAliveMs, log: (m) => host.log.info(m) })
    const getBin = () => resolveAgyBinary(host.config.command)
    this.quota = new QuotaReader(getBin, host.runCommand, host.config.quotaTtlMs, host.quotaNow)
  }

  private get disposed(): boolean { return this.shutdown.signal.aborted }
  private assertActive(): void { this.shutdown.signal.throwIfAborted() }
  private isIdle(c: Conversation): boolean { return c.turn === undefined && !c.inUse }
  private notify(changed: boolean): void { if (changed) this.host.onModelsChanged() }
  private stopSweeper(): void { if (this.sweeper) { clearInterval(this.sweeper); this.sweeper = undefined } }
  private binaryFp(bin?: string): string | undefined {
    try { return binaryFingerprint(bin ?? resolveAgyBinary(this.host.config.command)) } catch { return undefined }
  }
  private clearSession(c: Conversation): void {
    const s = c.session; c.session = undefined; if (s) this.bridge.forgetTenant(s.tenantKey)
  }
  private async closeAndClean(p: AcpProcess, id: string): Promise<void> {
    try { await p.closeSession(id) } finally { removeSessionArtifacts(this.home, id) }
  }
  contextWindowFor(model: string): number { return this.catalog.contextWindowFor(model) ?? 0 }
  settleConversation(key: string): void {
    const c = this.conversations.get(key); if (c) this.dropTurn(c, 'The owning Pi run settled.')
  }
  async readQuota(force = false): Promise<QuotaSnapshot> {
    this.assertActive(); return { ...(await this.quota.read(force)), account: this.accountInfo() }
  }

  effectiveEffort(model: string, requested: Effort): Effort {
    const offered = this.catalog.effortsFor(model)
    return offered.length > 0 ? nearestEffort(requested, offered) : (this.catalog.fixedEffort(model) ?? requested)
  }

  status(modelId?: string): RuntimeStatus {
    const target = modelId ?? this.lastTurn?.model
    const activeContextWindow = target ? this.catalog.contextWindowFor(target) : undefined
    const convs = [...this.conversations.values()]
    return {
      state: this.state, home: this.home, account: this.accountInfo(), defaultEffort: this.host.config.defaultEffort,
      ...(this.lastError !== undefined ? { error: this.lastError } : {}),
      ...(this.preflight ? { binary: this.preflight.binary, version: this.preflight.version } : {}),
      ...(activeContextWindow !== undefined ? { contextWindow: activeContextWindow } : {}),
      models: this.catalog.list().map((m) => {
        const cw = this.catalog.contextWindowFor(m.id)
        const base = { ...m, efforts: this.catalog.effortsFor(m.id), fixedEffort: this.catalog.fixedEffort(m.id) }
        return cw !== undefined ? { ...base, contextWindow: cw } : base
      }),
      efforts: [...this.catalog.effortList()],
      liveSessions: convs.filter((c) => c.session !== undefined).length,
      activeTurns: convs.filter((c) => c.turn?.isActive).length,
      ...(this.lastTurn ? { lastTurn: this.lastTurn } : {}),
    }
  }

  async ensureReady(): Promise<AcpProcess> {
    this.assertActive(); this.processIdleMs = 0
    if (!this.sweeper) {
      this.lastSweepAtMs = this.monotonicNow()
      this.sweeper = setInterval(() => void this.sweep(), SWEEP_INTERVAL_MS)
      this.sweeper.unref?.()
    }
    if (!this.starting && this.process?.alive) return this.process
    this.starting ??= this.start().finally(() => { this.starting = undefined })
    const proc = await this.starting
    this.assertOwner(proc)
    return proc
  }

  async warmup(options: { force?: boolean; signal?: AbortSignal } = {}): Promise<void> {
    this.assertActive(); options.signal?.throwIfAborted()
    if (this.warmupPromise) return abortable(this.warmupPromise, options.signal)
    this.notify(this.catalog.syncBinaryFingerprint(this.binaryFp()))
    if (!options.force && this.catalog.isCurrent()) return
    const hadProcess = this.process?.alive === true || this.starting !== undefined
    this.warmupPromise = (async () => {
      let proc: AcpProcess | undefined
      try {
        proc = await this.ensureReady()
        const result = await proc.newSession(
          { cwd: this.preflight?.workspace ?? this.home, mcpServers: [] }, { onUpdate: () => undefined }, 120_000,
        ).catch((error: unknown) => { throw mapError(error) })
        try {
          this.assertOwner(proc)
          const { configOptions, models, _meta } = result
          this.notify(this.catalog.observe(configOptions, models?.availableModels, _meta?.antigravity?.tier))
        } finally { await this.closeAndClean(proc, result.sessionId) }
      } finally { if (!hadProcess && proc) await this.stopIdleProcess(proc, { ignoreWarmup: true }) }
    })().finally(() => { this.warmupPromise = undefined })
    return abortable(this.warmupPromise, options.signal)
  }

  async resetConversations(): Promise<void> {
    if (this.disposed) return
    this.processIdleMs = 0
    const list = [...this.conversations.values()]
    for (const conv of list) this.dropTurn(conv, 'The Pi session changed.')
    await Promise.all(list.map((conv) => this.withLock(conv.key, async () => {
      if (this.conversations.get(conv.key) !== conv) return
      await this.resetSession(conv)
      this.conversations.delete(conv.key)
    })))
  }

  dispose(): Promise<void> {
    if (this.disposal) return this.disposal
    this.shutdown.abort(new LlmError('Antigravity provider was disposed', 'TRANSPORT'))
    this.stopSweeper()
    for (const conv of this.conversations.values()) {
      conv.turn?.abandon('The harness provider was unloaded.')
      this.clearSession(conv)
    }
    this.conversations.clear()
    this.teardownProcess(this.process, { stop: true })
    return (this.disposal = (async () => {
      await this.starting?.catch(() => undefined)
      await this.warmupPromise?.catch(() => undefined)
      await this.bridge.close()
      this.state = 'idle'
    })())
  }

  async *stream(options: GenerateOptions): AsyncGenerator<TurnChunk> {
    if (options.signal?.aborted) {
      if (options.sessionId !== undefined) this.settleConversation(options.sessionId)
      yield ABORTED_CHUNK; return
    }
    this.activeStreams++; this.processIdleMs = 0
    try {
      const proc = await this.ensureReady()
      const key = options.sessionId ?? `anon-${randomBytes(6).toString('hex')}`
      const release = await this.mutex.acquire(key, this.shutdown.signal)
      let conv: Conversation | undefined
      try {
        conv = await this.acquireConversation(key)
        this.assertOwner(proc, conv)
        const split = splitSystem(options)
        const tools = toBridgeTools(options.tools)
        conv.toolNames = new Set(tools.map((t) => t.name))
        const requestedEffort = asEffort(options.reasoningEffort) ?? this.host.config.defaultEffort
        if (options.signal?.aborted) {
          this.dropTurn(conv, 'The harness cancelled this request.'); yield ABORTED_CHUNK; return
        }

        if (conv.turn && conv.turn.pendingCallCount > 0) {
          const live = conv.session
          const eff = clampEffort(live?.configOptions ?? [], this.effectiveEffort(options.model, requestedEffort))
          const canResume = live && this.historyPrefixIntact(conv, split.system, split.messages) &&
            live.model === options.model && live.effort === eff
          if (!canResume) {
            this.dropTurn(
              conv,
              'The conversation history or model selection changed; rebuilding the session from the harness history.',
            )
          } else {
            const resumed = this.deliverResults(conv, split.messages, proc, tools)
            this.assertActive()
            if (resumed) {
              conv.knownIds = split.messages.map((m) => m.id ?? '')
              yield* this.pump(conv, resumed, proc, options, eff)
              return
            }
            this.dropTurn(conv, 'The conversation history changed; the harness restarted this turn.')
          }
        } else if (conv.turn) this.dropTurn(conv, 'Superseded by a newer request.')

        const plan = this.plan(conv, split.system, split.messages)
        if (plan.rebuild) await this.resetSession(conv)
        this.assertOwner(proc, conv)
        let supplementalTools: readonly BridgeTool[] = []
        if (!conv.session) {
          conv.systemHash = digest(split.system)
          supplementalTools = await this.openSession(conv, tools, proc)
        }
        const targetEffort = this.effectiveEffort(options.model, requestedEffort)
        const effort = await this.select(conv, proc, options.model, targetEffort)
        const session = this.requireSession(proc, conv)

        const prompts = plan.rebuild
          ? openingPrompts(plan.history, plan.input, { system: split.system, supplementalTools })
          : [inputPrompt(plan.input)]
        const blocks = prompts.at(-1)!
        const preludes = prompts.slice(0, -1)
        if (!plan.rebuild) {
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
          this.dropTurn(conv, 'The harness cancelled this request.'); yield ABORTED_CHUNK; return
        }

        conv.knownIds = split.messages.map((m) => m.id ?? '')
        yield* this.pump(conv, this.startTurn(conv, proc, blocks), proc, options, effort)
      } finally {
        try { if (conv) { conv.inUse = false; await this.afterStep(conv) } } finally { release() }
      }
    } finally { this.activeStreams--; this.processIdleMs = 0 }
  }

  private owns(proc: AcpProcess, conv?: Conversation, sessionId?: string): boolean {
    if (this.disposed || this.process !== proc || !proc.alive) return false
    return !conv || (this.conversations.get(conv.key) === conv &&
      (!sessionId || (conv.session?.process === proc && conv.session.sessionId === sessionId)))
  }
  private assertOwner(proc: AcpProcess, conv?: Conversation, sid?: string): void {
    this.assertActive(); if (!this.owns(proc, conv, sid)) throw ownershipError()
  }
  private requireSession(proc: AcpProcess, conv: Conversation): LiveSession {
    const s = conv.session; if (!s) throw ownershipError()
    this.assertOwner(proc, conv, s.sessionId); return s
  }
  private async withLock(key: string, fn: () => Promise<void>): Promise<void> {
    let release: () => void
    try { release = await this.mutex.acquire(key, this.shutdown.signal) }
    catch (error) { if (this.disposed) return; throw error }
    try { if (!this.disposed) await fn() } finally { release() }
  }
  private teardownProcess(
    proc: AcpProcess | undefined,
    opts: { stop?: boolean; nextState?: RuntimeStatus['state']; error?: string } = {},
  ): void {
    if (!proc) return
    if (this.process === proc) {
      this.stopSweeper(); this.process = undefined; this.processIdleMs = 0
      if (opts.nextState && !this.disposed) this.state = opts.nextState
      if (opts.error !== undefined) this.lastError = opts.error
    }
    if (opts.stop) proc.stop()
  }
  private markUnknownSession(error: unknown, proc: AcpProcess, conv: Conversation, sid: string): void {
    if (error instanceof JsonRpcRemoteError && error.rpc.code === -32002 && this.owns(proc, conv, sid))
      conv.needsRebuild = true
  }
  private accountInfo(): AccountInfo | undefined {
    const extra = isDefaultPiAgyHome(this.home) ? defaultAgyHomes() : []
    const email = this.readEmail([join(this.home, 'acp.log'), this.home, ...extra])
    const tier = this.catalog.tier()
    return email || tier ? { email, plan: tier?.name, tierId: tier?.id } : undefined
  }

  private harvestSessionTurnData(
    conv: Conversation,
    opts: {
      session?: SessionRef; turn?: AcpTurn; lastStepIdx?: number | null
      checkStepsError?: boolean; ifChangedSince?: string
    } = {},
  ): HiddenTurnError | undefined {
    const ref = opts.session ?? conv.session
    if (this.disposed || !ref?.sessionId) return undefined
    const data = readSessionTurnData(this.home, ref.sessionId, {
      metaFloorIdx: ref.model ? ref.metaFloorIdx : null, turnMetaFloorIdx: opts.turn?.metaFloorIdx ?? null,
      lastStepIdx: opts.lastStepIdx, checkStepsError: opts.checkStepsError, ifChangedSince: opts.ifChangedSince,
    })
    if (!data) return undefined
    if (conv.session?.sessionId === ref.sessionId) conv.session.lastDbStamp = data.stamp
    if (data.unchanged) return undefined
    if (opts.turn && data.estimatedTokensUsed !== undefined) opts.turn.estimatedContextTokens = data.estimatedTokensUsed
    if (ref.model) this.notify(this.catalog.observeContextWindow(ref.model, data.maxContextTokens))
    return data.hiddenError
  }

  private async runPromptSegment(
    conv: Conversation, proc: AcpProcess, session: SessionRef, blocks: AcpPromptBlock[], turn?: AcpTurn,
  ): Promise<AcpPromptResult> {
    const cursors = readSessionCursors(this.home, session.sessionId)
    const lastStepIdx = cursors?.lastStepIdx ?? null
    if (turn) {
      const floor = session.metaFloorIdx
      turn.metaFloorIdx = floor === null || cursors === null ? null : Math.max(floor, cursors.nextMetaIdx)
      turn.lastStepIdx = lastStepIdx; turn.estimatedContextTokens = undefined
    }
    let harvested = false
    try {
      const result = await proc.prompt(session.sessionId, blocks)
      harvested = true
      const checkStepsError = result.stopReason === 'end_turn' || result.stopReason === 'refusal'
      const hiddenError = this.harvestSessionTurnData(conv, { session, turn, lastStepIdx, checkStepsError })
      if (hiddenError) {
        if (hiddenError.needsRebuild) conv.needsRebuild = true
        throw new LlmError(hiddenError.message, hiddenError.code)
      }
      return result
    } catch (error) {
      this.markUnknownSession(error, proc, conv, session.sessionId)
      if (!harvested) this.harvestSessionTurnData(conv, { session, turn, checkStepsError: false })
      throw mapError(error)
    }
  }

  private async acquireConversation(key: string): Promise<Conversation> {
    this.assertActive()
    const touch = (c: Conversation) => ((c.inUse = true), (c.lastUsedMs = this.monotonicNow()), (c.idleMs = 0), c)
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
          .filter((c) => this.isIdle(c)).sort((a, b) => a.lastUsedMs - b.lastUsedMs)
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
        key, session: undefined, systemHash: undefined, toolNames: new Set(), inUse: true, knownIds: undefined,
        issuedIds: new Set(), turn: undefined, needsRebuild: false, lastUsedMs: this.monotonicNow(), idleMs: 0,
      }
      this.conversations.set(key, conv)
      return conv
    } finally { unlock() }
  }

  private async start(): Promise<AcpProcess> {
    this.state = 'starting'
    let proc: AcpProcess | undefined
    try {
      const preflight = await abortable(this.runPreflight(), this.shutdown.signal)
      this.assertActive(); await this.bridge.start(); this.assertActive()
      const argv = [
        preflight.binary, 'acp', '--gemini-dir', preflight.home, '--app-data-dir', 'agy',
        '--agent', BRIDGE_AGENT, '--process-per-session', '--disable-telemetry', '--log-file', preflight.logFile,
      ]
      proc = new AcpProcess({
        argv, cwd: preflight.workspace, spawn: this.host.spawnAcp, clientName: 'pi-agy-acp', clientVersion: VERSION,
        onExit: (error) => this.onProcessExit(started, error), log: (message) => this.host.log.warn(message),
      })
      const started = proc
      this.process = proc
      const init = await proc.start(120_000)
      this.assertOwner(proc)
      const agentVersion = init?.agentInfo?.version
      if (typeof agentVersion === 'string' && agentVersion.trim())
        assertSupportedAgyVersion(agentVersion, preflight.binary)
      this.notify(this.catalog.observeImageSupport(init?.agentCapabilities?.promptCapabilities?.image))
      this.state = 'ready'; this.lastError = undefined
      return proc
    } catch (error) {
      this.teardownProcess(proc, { stop: true })
      if (this.disposed) throw this.shutdown.signal.reason
      await this.bridge.close()
      this.assertActive(); this.stopSweeper()
      this.state = 'error'; this.lastError = errMsg(error)
      throw mapError(error)
    }
  }

  private runPreflight(): Promise<Preflight> {
    const warn = (message: string) => this.host.log.warn(message)
    if (this.preflight) { prepareHome(this.home, undefined, undefined, warn); return Promise.resolve(this.preflight) }
    return (this.preflightPromise ??= (async () => {
      const binary = resolveAgyBinary(this.host.config.command)
      this.notify(this.catalog.syncBinaryFingerprint(binaryFingerprint(binary)))
      const version = await readVersion(binary, this.host.runCommand)
      this.assertActive(); assertSupportedAgyVersion(version, binary)
      const workspace = prepareHome(this.home, undefined, undefined, warn)
      return (this.preflight = { binary, version, home: this.home, workspace, logFile: join(this.home, 'acp.log') })
    })().finally(() => { this.preflightPromise = undefined }))
  }

  private onProcessExit(proc: AcpProcess, error: Error): void {
    if (this.process === proc) {
      this.teardownProcess(proc, { nextState: 'error', error: error.message })
      if (!this.starting) void this.bridge.close()
      if (!this.disposed) this.host.log.warn(`runtime: ${error.message}`)
    }
    for (const conv of this.conversations.values()) {
      if (conv.session?.process !== proc) continue
      conv.turn?.fail(new LlmError(`Antigravity ACP process exited: ${error.message}`, 'TRANSPORT'))
      conv.turn = undefined; this.clearSession(conv); conv.needsRebuild = true
    }
  }

  private async openSession(
    conv: Conversation, tools: readonly BridgeTool[], proc: AcpProcess,
  ): Promise<readonly BridgeTool[]> {
    this.assertOwner(proc, conv)
    try { syncOAuthToken(this.home) }
    catch (error) { this.host.log.warn(`runtime: OAuth token sync skipped: ${errMsg(error)}`) }
    this.clearSession(conv)
    const compacted = tools.map(compactBridgeTool)
    const supplementalTools = tools.filter((raw, i) => compacted[i] !== raw)
    const advertisedToolDigests = new Map(tools.map((t) => [t.name, digest(t)]))
    const tenantKey = randomBytes(16).toString('hex')
    const secret = this.bridge.registerTenant(tenantKey, compacted, (req) => this.callTool(conv, req))

    const listener = {
      onUpdate: (update: AcpSessionUpdate) => {
        const session = conv.session
        if (!this.owns(proc, conv) || session?.tenantKey !== tenantKey) return
        if (update.sessionUpdate === 'config_option_update' && Array.isArray(update.configOptions)) {
          session.configOptions = update.configOptions
          this.notify(this.catalog.observe(update.configOptions))
        }
        if (recordReportedToolCall(session, update) === 'conflict')
          this.host.log.warn(`runtime: agent reported conflicting identity for tool call ${String(update.toolCallId)}`)
        conv.turn?.onUpdate(update)
        if (update.sessionUpdate === 'usage_update') {
          const hasWindow = session.model !== undefined && this.catalog.contextWindowFor(session.model) !== undefined
          const hasUsed = typeof update.used === 'number' && Number.isFinite(update.used) && update.used > 0
          if (!(hasWindow && hasUsed))
            this.harvestSessionTurnData(conv, { turn: conv.turn, ifChangedSince: session.lastDbStamp })
        }
      },
      onPermission: (request: AcpPermissionRequest): AcpPermissionOutcome => {
        if (!this.owns(proc, conv) || conv.session?.tenantKey !== tenantKey) return { outcome: 'cancelled' }
        const decision = decidePermission(request, {
          sessionId: conv.session.sessionId, turnActive: conv.turn?.isActive === true,
          reportedToolCalls: conv.session.reportedToolCalls, advertisedTools: conv.session.advertisedToolDigests,
          hasHandshake: this.bridge.hasHandshake(conv.session.tenantKey),
        })
        if (decision.refusalReason) {
          const label = request.toolCall?.title || request.toolCall?.name || 'unknown'
          this.host.log.warn(`runtime: refused permission request (${decision.refusalReason}): ${label}`)
        }
        return decision.outcome
      },
    }

    try {
      const mcp = {
        type: 'http', name: MCP_SERVER_NAME, url: `${this.bridge.url}/${tenantKey}`,
        headers: [{ name: 'Authorization', value: `Bearer ${secret}` }],
        // agy >= 1.5.26 lazy-loads ACP MCP servers via call_mcp_tool, whose flat permission lacks mcp_pi_* identity.
        _meta: { antigravity: { forceAllToolsEager: true } },
      }
      const params = {
        cwd: this.preflight?.workspace ?? this.home, mcpServers: [mcp],
        _meta: { antigravity: { systemPrompt: { append: bridgeSystemPrompt() } } },
      }
      const result = await proc.newSession(params, listener, 120_000)
      if (!this.owns(proc, conv)) {
        this.bridge.forgetTenant(tenantKey); await this.closeAndClean(proc, result.sessionId)
        this.assertActive(); throw ownershipError()
      }
      conv.session = {
        sessionId: result.sessionId, process: proc, tenantKey, configOptions: result.configOptions ?? [],
        advertisedToolDigests, knownTools: new Map(advertisedToolDigests), reportedToolCalls: new Map(),
        model: undefined, effort: undefined, metaFloorIdx: 0,
      }
      conv.needsRebuild = false; conv.issuedIds.clear()
      const { configOptions, models, _meta } = result
      this.notify(this.catalog.observe(configOptions, models?.availableModels, _meta?.antigravity?.tier))
      return supplementalTools
    } catch (error) { this.bridge.forgetTenant(tenantKey); this.clearSession(conv); throw mapError(error) }
  }

  private async select(conv: Conversation, proc: AcpProcess, model: string, effort: Effort): Promise<Effort> {
    const session = this.requireSession(proc, conv)
    const modelOption = findConfigOption(session.configOptions, 'model')
    const modelValues = modelOption?.options ? flattenConfigOptions(modelOption.options) : undefined
    if (modelValues && !modelValues.some((o) => o.value === model)) {
      const avail = modelValues.map((o) => o.value).join(', ')
      throw new LlmError(
        `Antigravity does not offer model "${model}" to this account; available: ${avail}`, 'UNKNOWN_MODEL',
      )
    }
    const switchedModel = session.model !== undefined && session.model !== model
    const previousFloor = session.metaFloorIdx
    if (switchedModel) {
      this.harvestSessionTurnData(conv); session.metaFloorIdx = null; session.lastDbStamp = undefined
    }
    if (session.model !== model && modelOption?.currentValue !== model)
      await this.applyConfigOption(conv, proc, session, modelOption?.id ?? 'model', model)
    if (switchedModel) {
      const cursors = readSessionCursors(this.home, session.sessionId)
      const next = previousFloor === null || cursors === null ? null : Math.max(previousFloor, cursors.nextMetaIdx)
      session.metaFloorIdx = next; session.lastDbStamp = undefined
    }
    session.model = model
    const levelOption = findConfigOption(session.configOptions, 'thought_level')
    const offered = offeredEffortsFrom(levelOption)
    const target = clampEffort(session.configOptions, effort)
    const canSet = this.catalog.supportsEffortSelection(model) && levelOption && (!offered || offered.length > 0)
    if (canSet && session.effort !== target && levelOption.currentValue !== target)
      await this.applyConfigOption(conv, proc, session, levelOption.id, target)
    return (session.effort = target)
  }

  private async applyConfigOption(
    conv: Conversation, proc: AcpProcess, session: LiveSession, optionId: string, value: string,
  ): Promise<void> {
    const configOptions = await proc.setConfigOption(session.sessionId, optionId, value).catch((error: unknown) => {
      this.markUnknownSession(error, proc, conv, session.sessionId)
      throw mapError(error)
    })
    this.assertOwner(proc, conv, session.sessionId)
    session.configOptions = configOptions
    this.notify(this.catalog.observe(configOptions))
  }

  private plan(conv: Conversation, system: string, messages: readonly RequestMessage[]) {
    if (conv.session && !conv.needsRebuild && this.historyPrefixIntact(conv, system, messages)) {
      let rest = messages.slice(conv.knownIds!.length)
      let skip = 0
      while (skip < rest.length) {
        const m = rest[skip]!
        const own = m.role === 'assistant'
          ? m.source.kind === 'model' && m.source.provider === this.host.config.provider
          : m.role === 'tool' && conv.issuedIds.has(m.toolCallId)
        if (!own) break
        skip++
      }
      rest = rest.slice(skip)
      if (rest.length > 0 && rest.every((m) => m.role === 'user' || m.role === 'system'))
        return { rebuild: false, history: [] as readonly RequestMessage[], input: rest }
    }
    let cut = messages.length
    while (cut > 0 && (messages[cut - 1]?.role === 'user' || messages[cut - 1]?.role === 'system')) cut--
    return { rebuild: true, history: messages.slice(0, cut), input: messages.slice(cut) }
  }

  private historyPrefixIntact(conv: Conversation, system: string, messages: readonly RequestMessage[]): boolean {
    return conv.knownIds !== undefined && conv.systemHash === digest(system) &&
      conv.knownIds.length <= messages.length && conv.knownIds.every((id, i) => messages[i]?.id === id)
  }
  private async resetSession(conv: Conversation): Promise<void> {
    const s = conv.session
    let closing: Promise<void> | undefined
    if (s) {
      this.harvestSessionTurnData(conv, { ifChangedSince: s.lastDbStamp })
      closing = this.closeAndClean(s.process, s.sessionId)
    }
    this.clearSession(conv); conv.knownIds = undefined; conv.needsRebuild = false
    await closing
  }
  private async runPrelude(
    conv: Conversation, proc: AcpProcess, blocks: AcpPromptBlock[], signal?: AbortSignal,
  ): Promise<void> {
    const session = this.requireSession(proc, conv)
    if (signal?.aborted) return void (conv.needsRebuild = true)
    const cancel = () => proc.cancel(session.sessionId)
    signal?.addEventListener('abort', cancel, { once: true })
    try {
      const result = await this.runPromptSegment(conv, proc, session, blocks)
      const stopped = result.stopReason === 'cancelled' || signal?.aborted
      if (stopped && this.owns(proc, conv, session.sessionId)) conv.needsRebuild = true
    } catch (error) { if (this.owns(proc, conv, session.sessionId)) conv.needsRebuild = true; throw error }
    finally { signal?.removeEventListener('abort', cancel) }
    this.assertOwner(proc, conv, session.sessionId)
  }
  private startTurn(conv: Conversation, proc: AcpProcess, blocks: AcpPromptBlock[]): AcpTurn {
    const session = this.requireSession(proc, conv)
    session.reportedToolCalls.clear()
    const turn = (conv.turn = new AcpTurn(randomBytes(6).toString('hex'), this.monotonicNow))
    try { turn.bindPrompt(this.runPromptSegment(conv, proc, session, blocks, turn)) }
    catch (error) { turn.fail(mapError(error)) }
    return turn
  }

  private async *pump(
    conv: Conversation, turn: AcpTurn, proc: AcpProcess, options: GenerateOptions, effort: Effort,
  ): AsyncGenerator<TurnChunk> {
    const ref: SessionRef | undefined = conv.session
      ? { sessionId: conv.session.sessionId, model: options.model, metaFloorIdx: conv.session.metaFloorIdx }
      : undefined
    let finishKind: string | undefined; let drained = false
    const cancel = () => { if (conv.turn === turn) this.dropTurn(conv, 'The harness cancelled this request.') }
    turn.releaseSignal?.(); turn.releaseSignal = undefined
    if (options.signal) {
      const sig = options.signal
      sig.addEventListener('abort', cancel, { once: true })
      turn.releaseSignal = () => sig.removeEventListener('abort', cancel)
      if (sig.aborted) cancel()
    }
    const signal = options.signal
      ? AbortSignal.any([options.signal, turn.cancellation.signal])
      : turn.cancellation.signal
    const pumpHost = {
      parkSettleMs: this.host.config.parkSettleMs, maxContinuations: this.host.config.longDecodeContinuations,
      continuePrompt: () => ref
        ? this.runPromptSegment(conv, proc, ref, [{ type: 'text', text: CONTINUE_PROMPT }], turn)
        : Promise.reject(ownershipError()),
      cancel: () => { if (conv.turn === turn && ref) proc.cancel(ref.sessionId) },
    }
    try {
      for await (const chunk of pumpStep(turn, pumpHost, signal)) {
        if (chunk.type === 'tool-call') conv.issuedIds.add(chunk.id)
        if (chunk.type === 'finish') finishKind = chunk.reason.kind
        yield chunk
        if (chunk.type === 'finish' && chunk.reason.kind === 'aborted') break
      }
      const interrupted = turn.guard(signal)
      if (interrupted && finishKind !== 'aborted') { finishKind = 'aborted'; yield interrupted }
      drained = true
    } catch (error) { finishKind = 'error'; throw mapError(error) }
    finally {
      const needHarvest = finishKind === 'aborted' || finishKind === 'error' ||
        (finishKind === 'tool-calls' && this.catalog.contextWindowFor(options.model) === undefined)
      if (needHarvest) this.harvestSessionTurnData(conv, { session: ref, ifChangedSince: conv.session?.lastDbStamp })
      if (!(drained && finishKind === 'tool-calls' && !signal.aborted && conv.turn === turn)) {
        const outcome = finishKind === 'error' ? 'error' : signal.aborted ? 'aborted' : !drained ? 'error' : 'completed'
        this.lastTurn = {
          model: options.model, effort, steps: turn.toolSteps + turn.continuations + 1, usage: turn.usage,
          outcome, durationMs: Math.max(0, this.monotonicNow() - turn.startedAtMs),
          retryNotices: turn.retryNotices, at: new Date().toISOString(),
        }
        if (conv.turn === turn) {
          if (!drained || finishKind === 'aborted' || finishKind === 'error')
            this.dropTurn(conv, 'The harness ended this request.')
          else { turn.complete(); conv.session?.reportedToolCalls.clear(); conv.turn = undefined }
        }
        if (finishKind === 'aborted' || !drained) await waitWithTimeout(turn.promptSettled, 5_000)
      }
    }
  }

  private deliverResults(
    conv: Conversation, messages: readonly RequestMessage[], proc: AcpProcess, tools: readonly BridgeTool[],
  ): AcpTurn | undefined {
    const session = this.requireSession(proc, conv)
    const turn = conv.turn!
    const results = new Map<string, Extract<RequestMessage, { role: 'tool' }>>()
    let last = -1
    messages.forEach((m, i) => {
      if (m.role === 'tool' && turn.calls.get(m.toolCallId)?.pending) {
        results.set(m.toolCallId, m); last = Math.max(last, i)
      }
    })
    if (results.size !== turn.pendingCallCount) return undefined
    const extras = messages.slice(last + 1)
    if (extras.some((m) => m.role === 'assistant' || m.role === 'tool')) return undefined
    const extraText = extras.length > 0 ? renderTranscript(extras) : ''
    const suffix = [consumeToolDelta(session, tools), extraText].filter(Boolean).join('\n\n')
    const bridgeResults = new Map<string, BridgeToolResult>(
      [...results].map(([id, m]) => [id, toBridgeResult(m.content, m.isError === true)]),
    )
    const delivery = turn.deliverToolResults(bridgeResults, suffix)
    if (delivery.resumed) return turn
    const transcript = renderTranscript(delivery.pending.map((c) => results.get(c.id)!))
    turn.complete('The agent ended the tool-waiting prompt.')
    const suffixBlock = delivery.suffix ? `\n\n${delivery.suffix}` : ''
    const text = `${transcript}${suffixBlock}\n\nContinue the task with these tool results.`
    return this.startTurn(conv, proc, [{ type: 'text', text }])
  }

  private dropTurn(conv: Conversation, reason: string): void {
    const turn = conv.turn
    if (!turn) return
    if (turn.isActive && conv.session) conv.session.process.cancel(conv.session.sessionId)
    conv.turn = undefined; turn.abandon(reason); conv.needsRebuild = true; conv.session?.reportedToolCalls.clear()
  }
  private async afterStep(conv: Conversation): Promise<void> {
    conv.lastUsedMs = this.monotonicNow(); conv.idleMs = 0; this.processIdleMs = 0
    if (!this.isIdle(conv)) return
    if (conv.key.startsWith('anon-')) { await this.resetSession(conv); this.conversations.delete(conv.key) }
    else if (!conv.session && this.conversations.get(conv.key) === conv) this.conversations.delete(conv.key)
  }
  private async callTool(conv: Conversation, request: BridgeCallRequest): Promise<BridgeToolResult> {
    if (request.acpSessionId !== undefined && request.acpSessionId !== conv.session?.sessionId)
      return textResult('Tenant session mismatch.', true)
    const turn = conv.turn
    if (!turn?.isActive) return textResult('No harness turn is waiting for this tool call.', true)
    const relayMs = this.host.relayAfterMs ?? this.host.config.relayAfterMs ?? DEFAULT_CONFIG.relayAfterMs
    if (request.name === AWAIT_TOOL_NAME) {
      const id = typeof request.arguments.call_id === 'string' ? request.arguments.call_id : ''
      const res = turn.awaitRelayedCall(id, relayMs, request.signal, request.commit)
      return res ?? textResult(`Unknown harness call id ${id}.`, true)
    }
    let { name, arguments: args } = request
    if (name === CALL_TOOL_NAME) {
      const raw = typeof request.arguments.name === 'string' ? request.arguments.name.trim() : ''
      name = raw.startsWith(AGENT_TOOL_PREFIX) ? raw.slice(AGENT_TOOL_PREFIX.length) : raw
      args = isRecord(request.arguments.arguments) ? request.arguments.arguments : {}
    }
    return conv.toolNames.has(name)
      ? turn.invokeTool(name, args, relayMs, request.signal, request.commit)
      : textResult(`The harness has no tool named ${name}.`, true)
  }
  private async stopIdleProcess(proc: AcpProcess, opts: { ignoreWarmup?: boolean } = {}): Promise<void> {
    const busy = this.disposed || this.starting || this.activeStreams > 0 || (!opts.ignoreWarmup && this.warmupPromise)
      || [...this.conversations.values()].some((c) => c.session !== undefined || !this.isIdle(c))
    if (this.process !== proc || busy) return
    this.teardownProcess(proc, { stop: true, nextState: 'idle' })
    await this.bridge.close()
  }

  sweep(): Promise<void> {
    const ttl = this.host.config.idleSessionTtlMs
    const now = this.monotonicNow()
    const slice = Math.min(Math.max(0, now - this.lastSweepAtMs), SWEEP_INTERVAL_MS * 2)
    this.lastSweepAtMs = now
    let allIdle = this.activeStreams === 0 && !this.warmupPromise && !this.starting
    const evictions: Promise<void>[] = []
    for (const conv of [...this.conversations.values()]) {
      if (!this.isIdle(conv)) { allIdle = false; continue }
      conv.idleMs += slice
      if (conv.idleMs <= ttl) continue
      evictions.push(
        this.withLock(conv.key, async () => {
          if (this.conversations.get(conv.key) !== conv || !this.isIdle(conv) || conv.idleMs <= ttl) return
          conv.inUse = true
          try {
            await this.resetSession(conv)
            if (this.conversations.get(conv.key) === conv) this.conversations.delete(conv.key)
          } finally { conv.inUse = false }
        }).catch((error: unknown) => this.host.log.warn(`runtime: session sweep cleanup failed: ${errMsg(error)}`)),
      )
    }
    const settled = evictions.length ? Promise.allSettled(evictions).then(() => undefined) : Promise.resolve()
    if (!allIdle || !this.process?.alive) { this.processIdleMs = 0; return settled }
    this.processIdleMs += slice
    if (this.processIdleMs > ttl) { const proc = this.process; return settled.then(() => this.stopIdleProcess(proc)) }
    return settled
  }
}

function clampEffort(configOptions: readonly AcpConfigOption[], effort: Effort): Effort {
  const offered = offeredEffortsFrom(findConfigOption(configOptions, 'thought_level'))
  return offered && offered.length > 0 && !offered.includes(effort) ? nearestEffort(effort, offered) : effort
}
function toBridgeResult(content: readonly ContentBlock[], isError: boolean): BridgeToolResult {
  const items = content.flatMap<BridgeContent>((b) =>
    b.type === 'text' && b.text ? [{ type: 'text', text: b.text }]
    : b.type === 'image' ? [{ type: 'image', data: b.data, mimeType: b.mimeType }] : [])
  const out: BridgeContent[] = items.length > 0 ? items : [{ type: 'text', text: '(no output)' }]
  return { content: out, ...(isError ? { isError: true } : {}) }
}
async function waitWithTimeout(promise: Promise<void>, ms: number): Promise<void> {
  const ac = new AbortController()
  const timeout = delay(ms, undefined, { signal: ac.signal }).catch(() => undefined)
  try { await Promise.race([promise, timeout]) } finally { ac.abort() }
}
export function mapError(error: unknown): Error {
  if (error instanceof LlmError) return error
  const message = errMsg(error)
  const opts = { cause: error }
  if (error instanceof JsonRpcClosedError)
    return new LlmError(`Antigravity ACP link closed: ${message}`, 'TRANSPORT', opts)
  const hit = classifyErrorText(message)
  if (hit) return new LlmError(hit.message, hit.code, opts)
  const isRemote = error instanceof JsonRpcRemoteError
  return new LlmError(isRemote ? `Antigravity: ${message}` : message, isRemote ? 'SERVER' : 'TRANSPORT', opts)
}
