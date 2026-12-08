import { setTimeout as delay } from 'node:timers/promises'
import type { AcpPromptResult, AcpSessionUpdate } from './acp-process.ts'
import { AGENT_TOOL_PREFIX, AWAIT_TOOL_NAME, type BridgeCallRequest, type BridgeToolResult } from './mcp-bridge.ts'
import type { TurnChunk } from './pi-stream.ts'
import { AsyncQueue, LlmError, type TokenUsage } from './util.ts'

export const ABORTED_CHUNK: TurnChunk = {
  type: 'finish', reason: { kind: 'aborted', failure: { message: 'Request aborted', code: 'ABORTED' } },
}
export const textResult = (text: string, isError = false): BridgeToolResult => ({
  content: [{ type: 'text', text }], ...(isError ? { isError: true } : {}),
})

const TRANSPORT_RETRY_RE = /^\s*⚠\s*API error \(attempt \d+\)/
const TRANSPORT_PREFIX = 'api error (attempt '
const MAX_HOLD_CHARS = 512
const MAX_RELAY_BUFFER_CHARS = 65_536
const RETRIES_FOOTER_RE = /\bretries remaining:\s*(\d*)\s*$/i
const LEADING_RETRY_RE = /^([\s\S]*?\bretries remaining:\s*[1-9]\d*[ \t]*(?:\r?\n)+)([\s\S]+)$/i
const PREFIX_NOTICES = ['there was a problem', 'a response attempt was discarded'] as const
const EXACT_NOTICES: readonly { text: string; stripPeriods?: boolean }[] = [
  { text: 'please keep your reasoning and response shorter', stripPeriods: true },
  { text: 'the stream was interrupted. please continue the task you were working on.' },
  { text: 'model output must contain either output text or tool calls, these cannot both be empty, please try again' },
  {
    text: 'model output error: ' +
      'model output must contain either output text or tool calls, these cannot both be empty, please try again',
  },
]

type Footer = { kind: 'incomplete' | 'zero' | 'positive'; start: number }

const normalizeNotice = (raw: string): string =>
  raw.replace(/⚠/g, ' ').replace(/(?:^|\n)\s*error:\s*/gi, ' ')
    .replace(/\s+/g, ' ').trim().toLowerCase()

function classifyNotice(raw: string): { kind: 'drop' | 'hold' | 'emit'; footer?: Footer; stripped?: string } {
  if (TRANSPORT_RETRY_RE.test(raw)) return { kind: 'drop' }
  const text = normalizeNotice(raw)
  if (!text) return { kind: raw.includes('⚠') ? 'hold' : 'emit' }
  const isTransportPrefix = TRANSPORT_PREFIX.startsWith(text) || /^api error \(attempt \d+$/.test(text)
  if (/^\s*⚠/.test(raw) && isTransportPrefix) return { kind: 'hold' }
  const m = RETRIES_FOOTER_RE.exec(text)
  const footer: Footer | undefined = m
    ? { kind: !m[1] ? 'incomplete' : Number(m[1]) === 0 ? 'zero' : 'positive', start: m.index }
    : undefined
  if (footer?.kind === 'zero') return { kind: 'emit', footer }
  const stripped = footer ? text.slice(0, footer.start).trim() : text
  for (const prefix of PREFIX_NOTICES) {
    if (text.startsWith(prefix)) {
      if (footer?.kind === 'positive') return { kind: 'drop', footer, stripped }
      if (/\bretries remaining:\s*\d+\s+\S/i.test(text)) return { kind: 'emit', footer, stripped }
      return { kind: text.length <= MAX_HOLD_CHARS ? 'hold' : 'emit', footer, stripped }
    }
    if (prefix.startsWith(text) && text.length >= 9) return { kind: 'hold' }
  }
  if (!stripped) {
    const kind = footer?.kind === 'positive' ? 'drop' : footer?.kind === 'incomplete' ? 'hold' : 'emit'
    return { kind, footer, stripped }
  }
  const noDots = stripped.replace(/\./g, '').replace(/\s+/g, ' ').trim()
  for (const notice of EXACT_NOTICES) {
    const candidate = notice.stripPeriods ? noDots : stripped
    if (candidate === notice.text) {
      const kind = !footer || footer.kind === 'positive' ? 'drop' : footer.kind === 'incomplete' ? 'hold' : 'emit'
      return { kind, footer, stripped }
    }
    if (!footer && notice.text.startsWith(candidate) && candidate.length >= 10) return { kind: 'hold' }
  }
  return { kind: 'retries remaining:'.startsWith(text) && text.startsWith('retries') ? 'hold' : 'emit' }
}

/** Classify streamed text as an internal agy retry notice (`drop`), possible prefix (`hold`), or text (`emit`). */
export function classifyAgentRetryNotice(raw: string): 'drop' | 'hold' | 'emit' { return classifyNotice(raw).kind }

export interface ParkedCall {
  readonly id: string; readonly name: string; readonly arguments: Record<string, unknown>
  readonly promise: Promise<BridgeToolResult>; readonly resolve: (result: BridgeToolResult) => void
}
export type TurnEvent =
  | { kind: 'thought' | 'text'; text: string }
  | { kind: 'park'; call: ParkedCall }
  | { kind: 'done'; result: AcpPromptResult }
  | { kind: 'error'; error: Error }
export interface ToolCallEntry {
  readonly call: ParkedCall; pending: boolean; delivery: 'idle' | 'waiting' | 'delivered'; relayed: boolean
}
type TurnTerminal = { kind: 'completed' | 'cancelled' } | { kind: 'failed'; error: Error }

export class AcpTurn {
  readonly cancellation = new AbortController()
  readonly startedAtMs: number
  readonly events = new AsyncQueue<TurnEvent>()
  readonly calls = new Map<string, ToolCallEntry>()
  releaseSignal: (() => void) | undefined
  toolSteps = 0; segmentToolSteps = 0; continuations = 0; retryNotices = 0
  promptSettled: Promise<void> = Promise.resolve()
  usage?: AcpPromptResult['usage']
  contextTokens?: number; estimatedContextTokens?: number
  metaFloorIdx: number | null = 0; lastStepIdx: number | null = -1; produced = false

  private terminal: TurnTerminal | undefined; private promptActive = false
  private readonly pendingSuffix: string[] = []
  private readonly relayBuffer: Array<Extract<TurnEvent, { kind: 'text' | 'thought' }>> = []
  private relayBufferChars = 0; private noticeHold = ''; private awaitingRetryFooter = false; private nextCall = 0
  private readonly turnTag: string

  constructor(turnTag: string, now: () => number = () => performance.now()) {
    this.turnTag = turnTag; this.startedAtMs = now()
  }
  get pendingCallCount(): number { let n = 0; for (const e of this.calls.values()) if (e.pending) n++; return n }
  get isActive(): boolean { return this.terminal === undefined }
  get isRelaying(): boolean { for (const e of this.calls.values()) if (e.relayed) return true; return false }

  bindPrompt(promise: Promise<AcpPromptResult>): void {
    this.promptActive = true
    this.promptSettled = promise.then(
      (result) => { this.promptActive = false; this.events.push({ kind: 'done', result }) },
      (error: unknown) => {
        this.promptActive = false
        this.fail(error instanceof Error ? error : new Error(String(error)))
      },
    )
  }

  private inactiveError(): Promise<BridgeToolResult> {
    const msg = this.terminal?.kind === 'failed'
      ? this.terminal.error.message
      : 'No harness turn is waiting for this tool call.'
    return Promise.resolve(textResult(msg, true))
  }

  invokeTool(
    name: string, args: Record<string, unknown>, relayAfterMs: number,
    signal: AbortSignal, commit?: BridgeCallRequest['commit'],
  ): Promise<BridgeToolResult> {
    if (!this.isActive) return this.inactiveError()
    const id = `agy_${this.turnTag}_${++this.nextCall}`
    const { promise, resolve } = Promise.withResolvers<BridgeToolResult>()
    promise.catch(() => undefined)
    const call: ParkedCall = { id, name, arguments: args, promise, resolve }
    this.flushRelays(true)
    const entry: ToolCallEntry = { call, pending: false, delivery: 'idle', relayed: false }
    this.calls.set(id, entry)
    this.events.push({ kind: 'park', call })
    return this.awaitCall(entry, relayAfterMs, signal, commit)
  }

  awaitRelayedCall(
    callId: string, relayAfterMs: number, signal: AbortSignal, commit?: BridgeCallRequest['commit'],
  ): Promise<BridgeToolResult> | undefined {
    if (!this.isActive) return this.inactiveError()
    const entry = this.calls.get(callId)
    if (!entry) return undefined
    if (entry.delivery === 'delivered')
      return Promise.resolve(textResult(`Tool call ${callId} result was already delivered.`))
    if (entry.delivery === 'waiting')
      return Promise.resolve(textResult(`Tool call ${callId} is already being awaited.`, true))
    if (signal.aborted) return Promise.resolve(textResult('The tool call was cancelled.', true))
    if (entry.relayed) { entry.relayed = false; if (!this.isRelaying) this.flushRelays(false) }
    return this.awaitCall(entry, relayAfterMs, signal, commit)
  }

  deliverToolResults(
    results: ReadonlyMap<string, BridgeToolResult>, suffix: string,
  ): { resumed: true } | { resumed: false; pending: ParkedCall[]; suffix: string } {
    const pending: ParkedCall[] = []
    for (const entry of this.calls.values()) if (entry.pending) { entry.pending = false; pending.push(entry.call) }
    if (!this.promptActive || !this.isActive) {
      const carried = [this.pendingSuffix.splice(0).join('\n\n'), suffix].filter(Boolean).join('\n\n')
      return { resumed: false, pending, suffix: carried }
    }
    if (suffix) this.pendingSuffix.push(suffix)
    for (const call of pending) { const result = results.get(call.id); if (result) call.resolve(result) }
    return { resumed: true }
  }

  private async awaitCall(
    entry: ToolCallEntry, relayAfterMs: number, signal: AbortSignal, commit?: BridgeCallRequest['commit'],
  ): Promise<BridgeToolResult> {
    entry.delivery = 'waiting'
    const timerAc = new AbortController()
    const { promise: aborted, resolve: onAbort } = Promise.withResolvers<'aborted'>()
    if (signal.aborted) onAbort('aborted')
    else signal.addEventListener('abort', () => onAbort('aborted'), { once: true, signal: timerAc.signal })
    const relay = delay(relayAfterMs, 'relay' as const, { signal: timerAc.signal }).catch(() => 'aborted' as const)
    try {
      const outcome = await Promise.race([entry.call.promise, relay, aborted])
      if (signal.aborted || outcome === 'aborted') return textResult('The tool call was cancelled.', true)
      if (outcome === 'relay') {
        entry.relayed = true
        const { id, name } = entry.call
        return textResult(
          `The harness is still running tool call ${id} (${name}). ` +
          `Call ${AGENT_TOOL_PREFIX}${AWAIT_TOOL_NAME} with {"call_id":"${id}"} now to receive its result. ` +
          'Do not repeat the original call and do not answer the user before the result arrives.',
        )
      }
      const finalize = (): BridgeToolResult => {
        entry.delivery = 'delivered'; entry.relayed = false; this.flushRelays(true)
        const suffix = this.pendingSuffix.splice(0).join('\n\n')
        return suffix
          ? { ...outcome, content: [...outcome.content, { type: 'text', text: `\n\n${suffix}` }] }
          : outcome
      }
      return commit ? commit(finalize) : finalize()
    } finally {
      if (entry.delivery === 'waiting') entry.delivery = 'idle'
      timerAc.abort()
    }
  }

  private flushRelays(clearFlags: boolean): void {
    if (clearFlags) {
      let had = false
      for (const e of this.calls.values()) if (e.relayed) { e.relayed = false; had = true }
      if (!had) return
    }
    for (const event of this.relayBuffer) this.events.push(event)
    this.relayBuffer.length = 0; this.relayBufferChars = 0
    const held = this.recoverNoticeHold()
    if (held) this.events.push({ kind: 'text', text: held })
  }

  private emitOrBuffer(event: Extract<TurnEvent, { kind: 'text' | 'thought' }>): void {
    if (!this.isRelaying) return this.events.push(event)
    const remaining = MAX_RELAY_BUFFER_CHARS - this.relayBufferChars
    if (remaining <= 0) return
    const text = event.text.slice(0, remaining)
    this.relayBufferChars += text.length
    const tail = this.relayBuffer.at(-1)
    if (tail?.kind === event.kind) tail.text += text
    else this.relayBuffer.push({ kind: event.kind, text })
  }

  onUpdate(update: AcpSessionUpdate): void {
    if (!this.isActive) return
    const isUsage = update.sessionUpdate === 'usage_update'
    if (isUsage && typeof update.used === 'number' && Number.isFinite(update.used) && update.used > 0)
      return void (this.contextTokens = update.used)
    const text = update.content?.type === 'text' ? (update.content.text ?? '') : ''
    if (update.sessionUpdate === 'agent_message_chunk' && text) {
      this.consumeMessage(text)
    } else if (update.sessionUpdate === 'agent_thought_chunk') {
      const held = this.recoverNoticeHold()
      if (held) this.emitOrBuffer({ kind: 'text', text: held })
      if (text) { this.awaitingRetryFooter = false; this.emitOrBuffer({ kind: 'thought', text }) }
    }
  }

  private recordDroppedNotice(raw: string, footer?: Footer, stripped?: string): void {
    if (stripped === '' && footer?.kind === 'positive') {
      if (!this.awaitingRetryFooter) this.retryNotices++
      this.awaitingRetryFooter = false
      return
    }
    this.retryNotices++; this.awaitingRetryFooter = !TRANSPORT_RETRY_RE.test(raw) && !footer
  }
  private consumeMessage(text: string): void {
    let remaining = this.noticeHold + text
    this.noticeHold = ''
    while (remaining) {
      const cls = classifyNotice(remaining)
      if (cls.kind === 'hold') return void (this.noticeHold = remaining)
      if (cls.kind === 'drop') return this.recordDroppedNotice(remaining, cls.footer, cls.stripped)
      const lead = LEADING_RETRY_RE.exec(remaining)
      const leadCls = lead ? classifyNotice(lead[1]!) : undefined
      if (lead && leadCls?.kind === 'drop') {
        this.recordDroppedNotice(lead[1]!, leadCls.footer, leadCls.stripped)
        remaining = lead[2]!
        continue
      }
      this.awaitingRetryFooter = false
      return this.emitOrBuffer({ kind: 'text', text: remaining })
    }
  }
  recoverNoticeHold(): string {
    const held = this.noticeHold
    if (!held) return ''
    this.noticeHold = ''
    const cls = classifyNotice(held)
    if (cls.kind === 'drop') { this.recordDroppedNotice(held, cls.footer, cls.stripped); return '' }
    this.awaitingRetryFooter = false
    return held
  }
  private terminate(terminal: TurnTerminal, reason: string): void {
    this.terminal ??= terminal
    if (terminal.kind === 'cancelled' && this.terminal.kind === 'cancelled') this.cancellation.abort()
    for (const e of this.calls.values()) e.relayed = false
    this.pendingSuffix.length = 0; this.relayBuffer.length = 0; this.relayBufferChars = 0
    if (terminal.kind === 'failed') this.events.push({ kind: 'error', error: terminal.error })
    this.releaseSignal?.(); this.releaseSignal = undefined
    const err = textResult(reason, true)
    for (const e of this.calls.values()) { e.pending = false; e.call.resolve(err) }
  }
  complete(reason = 'The turn completed.'): void { this.terminate({ kind: 'completed' }, reason) }
  abandon(reason: string): void { this.terminate({ kind: 'cancelled' }, reason) }
  fail(error: Error): void { this.terminate({ kind: 'failed', error }, error.message) }
  guard(signal?: AbortSignal): TurnChunk | undefined {
    if (signal?.aborted) this.abandon('The harness cancelled this request.')
    if (this.terminal?.kind === 'failed') throw this.terminal.error
    return this.terminal?.kind === 'cancelled' ? ABORTED_CHUNK : undefined
  }
}

export interface PumpHost {
  parkSettleMs: number; maxContinuations: number; continuePrompt(): Promise<AcpPromptResult>; cancel(): void
}
export interface TokenUsageOptions {
  contextTokens?: number; estimatedContextTokens?: number; lastSegmentUsage?: AcpPromptResult['usage']
}

const USAGE_KEYS = [
  'inputTokens', 'outputTokens', 'cachedReadTokens', 'cachedWriteTokens', 'thoughtTokens', 'totalTokens',
] as const
const nonNegInt = (v?: number) => (v !== undefined && Number.isFinite(v) ? Math.max(0, Math.round(v)) : 0)
const posInt = (v?: number) => (typeof v === 'number' && Number.isFinite(v) && v > 0 ? Math.round(v) : undefined)

function accumulateRawUsage(
  prior: AcpPromptResult['usage'], next: AcpPromptResult['usage'],
): AcpPromptResult['usage'] {
  if (!prior || !next) return prior ?? next
  const out: NonNullable<AcpPromptResult['usage']> = {}
  for (const k of USAGE_KEYS)
    if (prior[k] !== undefined || next[k] !== undefined) out[k] = (prior[k] ?? 0) + (next[k] ?? 0)
  return out
}

function capPromptBuckets(buckets: readonly [number, number, number], cap: number): [number, number, number] {
  const sum = buckets[0] + buckets[1] + buckets[2]
  if (sum <= cap || sum === 0) return [buckets[0], buckets[1], buckets[2]]
  if (cap <= 0) return [0, 0, 0]
  const exact = buckets.map((b) => (b / sum) * cap) as [number, number, number]
  const floors = exact.map((e, i) => Math.min(buckets[i]!, Math.floor(e))) as [number, number, number]
  let rem = cap - (floors[0] + floors[1] + floors[2])
  for (const i of [0, 1, 2].sort((a, b) => exact[b]! - floors[b]! - (exact[a]! - floors[a]!))) {
    if (rem <= 0) break
    if (floors[i]! < buckets[i]!) { floors[i]! += 1; rem -= 1 }
  }
  return floors
}

/** Normalize cumulative ACP turn usage into single-call Pi prompt buckets to avoid false context overflow. */
export function toTokenUsage(
  usage: AcpPromptResult['usage'], calls = 1, options?: TokenUsageOptions,
): TokenUsage | undefined {
  if (!usage) return undefined
  const output = nonNegInt(usage.outputTokens)
  const reasoning = posInt(usage.thoughtTokens)
  const seg = options?.lastSegmentUsage ?? usage
  const bucketsOf = (u: NonNullable<AcpPromptResult['usage']>): [number, number, number] =>
    [nonNegInt(u.inputTokens), nonNegInt(u.cachedReadTokens), nonNegInt(u.cachedWriteTokens)]
  const segBuckets = bucketsOf(seg)
  const segPromptSum = segBuckets[0] + segBuckets[1] + segBuckets[2]
  const promptSource = segPromptSum > 0 ? seg : usage
  const liveContext = posInt(options?.contextTokens) ?? posInt(options?.estimatedContextTokens)
  const promptCap = liveContext ?? Math.max(0, Math.round(segPromptSum / Math.max(1, calls)))
  const [input, cacheRead, cacheWrite] = capPromptBuckets(segPromptSum > 0 ? segBuckets : bucketsOf(usage), promptCap)
  const hasCacheRead =
    promptSource.cachedReadTokens !== undefined || usage.cachedReadTokens !== undefined || cacheRead > 0
  return {
    inputTokens: input, outputTokens: output, totalTokens: liveContext ?? promptCap + nonNegInt(seg.outputTokens),
    ...(hasCacheRead ? { cacheReadTokens: cacheRead } : {}),
    ...(cacheWrite > 0 ? { cacheWriteTokens: cacheWrite } : {}),
    ...(reasoning !== undefined && output > 0 ? { reasoningTokens: Math.min(output, reasoning) } : {}),
  }
}

function finishForStop(stop: string): TurnChunk {
  if (stop === 'end_turn') return { type: 'finish', reason: { kind: 'stop' } }
  if (stop === 'max_tokens') return { type: 'finish', reason: { kind: 'max-tokens' } }
  if (stop === 'cancelled') {
    const failure = { message: 'Antigravity cancelled the turn', code: 'ABORTED' as const }
    return { type: 'finish', reason: { kind: 'aborted', failure } }
  }
  if (stop === 'refusal') {
    const failure = { message: 'Antigravity refused the request', code: 'REFUSAL' as const }
    return { type: 'finish', reason: { kind: 'error', failure } }
  }
  return {
    type: 'finish',
    reason: { kind: 'error', failure: { message: `Antigravity stopped: ${stop}`, code: 'PROVIDER_ERROR' } },
  }
}

/** Stream one Pi model step out of a running ACP turn with strict inter-chunk abort precedence. */
export async function* pumpStep(
  turn: AcpTurn, host: PumpHost, signal: AbortSignal | undefined,
): AsyncGenerator<TurnChunk> {
  const cancel = () => turn.abandon('The harness cancelled this request.')
  const check = () => { const a = turn.guard(signal); if (a) host.cancel(); return a }
  signal?.addEventListener('abort', cancel, { once: true })
  if (signal?.aborted) cancel()
  try {
    for (;;) {
      let abort: TurnChunk | undefined
      if ((abort = check())) { yield abort; return }
      await turn.events.wait(signal)
      if ((abort = check())) { yield abort; return }
      if (!turn.isRelaying && turn.events.peek()?.kind !== 'text') {
        const held = turn.recoverNoticeHold()
        if (held) { turn.produced = true; yield { type: 'text', text: held }; continue }
      }
      const event = turn.events.shift()
      if (!event) continue
      if (event.kind === 'thought') { yield { type: 'reasoning', text: event.text }; continue }
      if (event.kind === 'text') { turn.produced = true; yield { type: 'text', text: event.text }; continue }
      if (event.kind === 'park') {
        turn.produced = true
        const batch: ParkedCall[] = [event.call]
        while (await turn.events.wait(signal, host.parkSettleMs)) {
          if (turn.events.peek()?.kind !== 'park') break
          batch.push((turn.events.shift() as Extract<TurnEvent, { kind: 'park' }>).call)
        }
        for (const call of batch) {
          if ((abort = check())) { yield abort; return }
          const entry = turn.calls.get(call.id)
          if (entry) entry.pending = true
          yield { type: 'tool-call', id: call.id, name: call.name, arguments: call.arguments }
        }
        if ((abort = check())) { yield abort; return }
        turn.toolSteps++; turn.segmentToolSteps++
        yield { type: 'finish', reason: { kind: 'tool-calls' } }
        return
      }
      if (event.kind === 'done') {
        turn.usage = accumulateRawUsage(turn.usage, event.result.usage)
        const stop = event.result.stopReason
        if (stop === 'max_tokens' && !turn.isRelaying && turn.continuations < host.maxContinuations) {
          turn.continuations++; turn.segmentToolSteps = 0
          turn.contextTokens = undefined; turn.estimatedContextTokens = undefined
          turn.bindPrompt(host.continuePrompt())
          continue
        }
        const prematureRelay = (stop === 'end_turn' || stop === 'max_tokens') && turn.isRelaying
        const segCalls =
          event.result.usage !== undefined ? turn.segmentToolSteps + 1 : turn.toolSteps + turn.continuations + 1
        const usage = toTokenUsage(turn.usage, segCalls, {
          contextTokens: turn.contextTokens, estimatedContextTokens: turn.estimatedContextTokens,
          lastSegmentUsage: event.result.usage ?? turn.usage,
        })
        if (usage) { if ((abort = check())) { yield abort; return }; yield { type: 'usage', usage } }
        if (prematureRelay)
          throw new LlmError('Antigravity ended the turn before retrieving relayed tool result(s)', 'PROVIDER_ERROR')
        if (stop === 'end_turn' && !turn.produced)
          throw new LlmError('Antigravity ended the turn without visible output', 'EMPTY_RESPONSE')
        turn.complete()
        const finalChunk = finishForStop(stop)
        if ((abort = check())) { yield abort; return }
        if (finalChunk.type === 'finish' && finalChunk.reason.kind === 'aborted') host.cancel()
        yield finalChunk
        return
      }
      if (event.kind === 'error') { turn.fail(event.error); turn.guard(signal); return }
    }
  } catch (error) {
    turn.fail(error instanceof Error ? error : new Error(String(error)))
    const interrupted = check()
    if (interrupted) yield interrupted
  } finally { signal?.removeEventListener('abort', cancel) }
}
