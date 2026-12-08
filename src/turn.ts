import type { AcpPromptResult, AcpSessionUpdate } from './acp-process.ts'
import {
  AGENT_TOOL_PREFIX,
  AWAIT_TOOL_NAME,
  type BridgeCallRequest,
  type BridgeToolResult,
} from './mcp-bridge.ts'
import { LlmError } from './protocol.ts'
import type { ContentBlock, StreamChunk, TokenUsage } from './protocol.ts'
import { AsyncQueue, deferred, type Deferred } from './util.ts'

export const ABORTED_CHUNK: StreamChunk = {
  type: 'finish',
  reason: { kind: 'aborted', failure: { message: 'Request aborted', code: 'ABORTED' } },
}

const TRANSPORT_RETRY_RE = /^\s*⚠\s*API error \(attempt \d+\)/
const TRANSPORT_PREFIX = 'api error (attempt '
const MAX_HOLD_CHARS = 512
const RETRIES_FOOTER_RE = /\bretries remaining:\s*(\d*)\s*$/i
const LEADING_RETRY_RE = /^([\s\S]*?\bretries remaining:\s*[1-9]\d*[ \t]*(?:\r?\n)+)([\s\S]+)$/i

const PREFIX_NOTICES = [
  'there was a problem',
  'a response attempt was discarded',
] as const

const EXACT_NOTICES: readonly { text: string; stripPeriods?: boolean }[] = [
  { text: 'please keep your reasoning and response shorter', stripPeriods: true },
  { text: 'the stream was interrupted. please continue the task you were working on.' },
  { text: 'model output error: model output must contain either output text or tool calls, these cannot both be empty, please try again' },
  { text: 'model output must contain either output text or tool calls, these cannot both be empty, please try again' },
]

function normalizeNotice(raw: string): string {
  return raw
    .replace(/⚠/g, ' ')
    .replace(/(?:^|\n)\s*error:\s*/gi, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .toLowerCase()
}

function parseFooter(
  text: string,
): { kind: 'incomplete' | 'zero' | 'positive'; start: number } | undefined {
  const m = RETRIES_FOOTER_RE.exec(text)
  if (!m) return undefined
  const digits = m[1] ?? ''
  return {
    kind: digits.length === 0 ? 'incomplete' : Number(digits) === 0 ? 'zero' : 'positive',
    start: m.index,
  }
}

/** Classify streamed text as an internal agy retry/output-cap notice (`drop`), possible prefix (`hold`), or model text (`emit`). */
export function classifyAgentRetryNotice(raw: string): 'drop' | 'hold' | 'emit' {
  if (TRANSPORT_RETRY_RE.test(raw)) return 'drop'
  const text = normalizeNotice(raw)
  if (!text) return raw.includes('⚠') ? 'hold' : 'emit'
  if (/^\s*⚠/.test(raw) && (TRANSPORT_PREFIX.startsWith(text) || /^api error \(attempt \d+$/.test(text)))
    return 'hold'

  const footer = parseFooter(text)
  // Terminal exhaustion (`Retries remaining: 0`) must surface to the user.
  if (footer?.kind === 'zero') return 'emit'

  for (const prefix of PREFIX_NOTICES) {
    if (text.startsWith(prefix)) {
      if (footer?.kind === 'positive') return 'drop'
      if (/\bretries remaining:\s*\d+\s+\S/i.test(text)) return 'emit'
      return text.length <= MAX_HOLD_CHARS ? 'hold' : 'emit'
    }
    if (prefix.startsWith(text) && text.length >= 9) return 'hold'
  }

  const stripped = footer ? text.slice(0, footer.start).trim() : text
  if (!stripped) return footer?.kind === 'positive' ? 'drop' : footer?.kind === 'incomplete' ? 'hold' : 'emit'

  const noDots = stripped.replace(/\./g, '').replace(/\s+/g, ' ').trim()
  for (const notice of EXACT_NOTICES) {
    const candidate = notice.stripPeriods ? noDots : stripped
    if (candidate === notice.text)
      return !footer || footer.kind === 'positive' ? 'drop' : footer.kind === 'incomplete' ? 'hold' : 'emit'
    if (!footer && notice.text.startsWith(candidate) && candidate.length >= 10)
      return 'hold'
  }
  if ('retries remaining:'.startsWith(text) && text.startsWith('retries')) return 'hold'
  return 'emit'
}

export interface ParkedCall {
  readonly id: string
  readonly name: string
  readonly argumentsJson: string
  readonly result: Deferred<BridgeToolResult>
}

export type TurnEvent =
  | { kind: 'thought'; text: string }
  | { kind: 'text'; text: string }
  | { kind: 'park'; call: ParkedCall }
  | { kind: 'done'; result: AcpPromptResult }
  | { kind: 'error'; error: Error }

export interface ToolCallEntry {
  readonly call: ParkedCall
  pending: boolean
  delivery: 'idle' | 'waiting' | 'delivered'
  relayed: boolean
}

type TurnTerminal =
  | { kind: 'completed' | 'cancelled' }
  | { kind: 'failed'; error: Error }

const MAX_RELAY_BUFFER_CHARS = 65_536

const textResult = (text: string, isError = false): BridgeToolResult => ({
  content: [{ type: 'text', text }],
  ...(isError ? { isError: true } : {}),
})

export class AcpTurn {
  readonly cancellation = new AbortController()
  readonly startedAtMs: number
  readonly events = new AsyncQueue<TurnEvent>()
  readonly calls = new Map<string, ToolCallEntry>()
  releaseSignal: (() => void) | undefined
  toolSteps = 0
  segmentToolSteps = 0
  continuations = 0
  promptSettled: Promise<void> = Promise.resolve()
  usage?: AcpPromptResult['usage']
  contextTokens?: number
  estimatedContextTokens?: number
  metaFloorIdx: number | null = 0
  lastStepIdx: number | null = -1
  produced = false
  retryNotices = 0

  private terminal: TurnTerminal | undefined
  private promptActive = false
  private readonly pendingSuffix: string[] = []
  private readonly relayBuffer: Array<Extract<TurnEvent, { kind: 'text' | 'thought' }>> = []
  private relayBufferChars = 0
  private noticeHold = ''
  private awaitingRetryFooter = false
  private nextCall = 0
  private readonly turnTag: string

  constructor(turnTag: string, now: () => number = () => performance.now()) {
    this.turnTag = turnTag
    this.startedAtMs = now()
  }

  get pendingCallCount(): number {
    let count = 0
    for (const entry of this.calls.values()) if (entry.pending) count++
    return count
  }

  isPendingCall(callId: string): boolean {
    return this.calls.get(callId)?.pending === true
  }

  markPending(callId: string): void {
    const entry = this.calls.get(callId)
    if (entry) entry.pending = true
  }

  get isActive(): boolean {
    return this.terminal === undefined
  }

  get isPromptActive(): boolean {
    return this.promptActive && this.terminal === undefined
  }

  get isRelaying(): boolean {
    for (const entry of this.calls.values()) if (entry.relayed) return true
    return false
  }

  bindPrompt(
    promise: Promise<AcpPromptResult>,
    options?: { mapError?: (error: unknown) => Error },
  ): void {
    this.promptActive = true
    this.promptSettled = promise.then(
      (result) => {
        this.promptActive = false
        this.events.push({ kind: 'done', result })
      },
      (error: unknown) => {
        this.promptActive = false
        this.fail(
          options?.mapError
            ? options.mapError(error)
            : error instanceof Error
              ? error
              : new Error(String(error)),
        )
      },
    )
  }

  private endedReason(): string {
    return this.terminal?.kind === 'failed'
      ? this.terminal.error.message
      : 'No harness turn is waiting for this tool call.'
  }

  park(name: string, args: Record<string, unknown>): ParkedCall {
    const id = `agy_${this.turnTag}_${++this.nextCall}`
    const argumentsJson = JSON.stringify(args)
    const call: ParkedCall = { id, name, argumentsJson, result: deferred<BridgeToolResult>() }
    if (!this.isActive) {
      call.result.resolve(textResult(this.endedReason(), true))
      return call
    }
    this.releaseRelays()
    this.calls.set(id, { call, pending: false, delivery: 'idle', relayed: false })
    this.events.push({ kind: 'park', call })
    return call
  }

  invokeTool(
    name: string,
    args: Record<string, unknown>,
    relayAfterMs: number,
    signal: AbortSignal,
    commit?: BridgeCallRequest['commit'],
  ): Promise<BridgeToolResult> {
    if (!this.isActive) return Promise.resolve(textResult(this.endedReason(), true))
    const call = this.park(name, args)
    return this.awaitCall(this.calls.get(call.id)!, relayAfterMs, signal, commit)
  }

  awaitRelayedCall(
    callId: string,
    relayAfterMs: number,
    signal: AbortSignal,
    commit?: BridgeCallRequest['commit'],
  ): Promise<BridgeToolResult> | undefined {
    if (!this.isActive) return Promise.resolve(textResult(this.endedReason(), true))
    const entry = this.calls.get(callId)
    if (!entry) return undefined
    if (entry.delivery === 'delivered')
      return Promise.resolve(textResult(`Tool call ${callId} result was already delivered.`))
    if (entry.delivery === 'waiting')
      return Promise.resolve(textResult(`Tool call ${callId} is already being awaited.`, true))
    if (signal.aborted)
      return Promise.resolve(textResult('The tool call was cancelled.', true))
    if (entry.relayed) {
      entry.relayed = false
      if (!this.isRelaying) this.flushRelayBuffer()
    }
    return this.awaitCall(entry, relayAfterMs, signal, commit)
  }

  deliverToolResults(
    results: ReadonlyMap<string, BridgeToolResult>,
    suffix: string,
  ): { resumed: true } | { resumed: false; pending: ParkedCall[]; suffix: string } {
    const pending: ParkedCall[] = []
    for (const entry of this.calls.values()) {
      if (!entry.pending) continue
      entry.pending = false
      pending.push(entry.call)
    }
    if (!this.isPromptActive) {
      const carried = this.pendingSuffix.splice(0).join('\n\n')
      return { resumed: false, pending, suffix: [carried, suffix].filter(Boolean).join('\n\n') }
    }
    if (suffix) this.pendingSuffix.push(suffix)
    for (const call of pending) {
      const result = results.get(call.id)
      if (result) call.result.resolve(result)
    }
    return { resumed: true }
  }

  private async awaitCall(
    entry: ToolCallEntry,
    relayAfterMs: number,
    signal: AbortSignal,
    commit?: BridgeCallRequest['commit'],
  ): Promise<BridgeToolResult> {
    entry.delivery = 'waiting'
    let timer: ReturnType<typeof setTimeout> | undefined
    const relay = new Promise<'relay'>((resolve) => {
      timer = setTimeout(() => resolve('relay'), relayAfterMs)
    })
    let onAbort: (() => void) | undefined
    const aborted = new Promise<'aborted'>((resolve) => {
      if (signal.aborted) resolve('aborted')
      else {
        onAbort = () => resolve('aborted')
        signal.addEventListener('abort', onAbort, { once: true })
      }
    })
    try {
      const outcome = await Promise.race([entry.call.result.promise, relay, aborted])
      if (signal.aborted || outcome === 'aborted')
        return textResult('The tool call was cancelled.', true)
      if (outcome === 'relay') {
        entry.relayed = true
        return textResult(
          `The harness is still running tool call ${entry.call.id} (${entry.call.name}). Call ${AGENT_TOOL_PREFIX}${AWAIT_TOOL_NAME} with {"call_id":"${entry.call.id}"} now to receive its result. Do not repeat the original call and do not answer the user before the result arrives.`,
        )
      }
      const finalize = (): BridgeToolResult => {
        entry.delivery = 'delivered'
        entry.relayed = false
        this.releaseRelays()
        const suffix = this.pendingSuffix.splice(0).join('\n\n')
        return suffix
          ? { ...outcome, content: [...outcome.content, { type: 'text', text: `\n\n${suffix}` }] }
          : outcome
      }
      return commit ? commit(finalize) : finalize()
    } finally {
      if (entry.delivery === 'waiting') entry.delivery = 'idle'
      if (timer !== undefined) clearTimeout(timer)
      if (onAbort) signal.removeEventListener('abort', onAbort)
    }
  }

  private clearRelay(): void {
    for (const entry of this.calls.values()) entry.relayed = false
    this.pendingSuffix.length = 0
    this.relayBuffer.length = 0
    this.relayBufferChars = 0
  }

  private releaseRelays(): void {
    let had = false
    for (const entry of this.calls.values()) {
      if (entry.relayed) {
        entry.relayed = false
        had = true
      }
    }
    if (had) this.flushRelayBuffer()
  }

  private flushRelayBuffer(): void {
    for (const event of this.relayBuffer) this.events.push(event)
    this.relayBuffer.length = 0
    this.relayBufferChars = 0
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
    if (
      update.sessionUpdate === 'usage_update' &&
      typeof update.used === 'number' &&
      Number.isFinite(update.used) &&
      update.used > 0
    ) {
      this.contextTokens = update.used
      return
    }
    const text = update.content?.type === 'text' ? (update.content.text ?? '') : ''
    if (update.sessionUpdate === 'agent_message_chunk' && text) {
      this.consumeMessage(text)
    } else if (update.sessionUpdate === 'agent_thought_chunk') {
      const held = this.recoverNoticeHold()
      if (held) this.emitOrBuffer({ kind: 'text', text: held })
      if (text) {
        this.awaitingRetryFooter = false
        this.emitOrBuffer({ kind: 'thought', text })
      }
    }
  }

  private recordDroppedNotice(raw: string): void {
    const text = normalizeNotice(raw)
    const footer = parseFooter(text)
    const stripped = footer ? text.slice(0, footer.start).trim() : text
    if (!stripped && footer?.kind === 'positive') {
      if (!this.awaitingRetryFooter) this.retryNotices++
      this.awaitingRetryFooter = false
      return
    }
    this.retryNotices++
    this.awaitingRetryFooter = !TRANSPORT_RETRY_RE.test(raw) && !footer
  }

  private consumeMessage(text: string): void {
    let remaining = this.noticeHold + text
    this.noticeHold = ''
    while (remaining) {
      const kind = classifyAgentRetryNotice(remaining)
      if (kind === 'hold') {
        this.noticeHold = remaining
        return
      }
      if (kind === 'drop') {
        this.recordDroppedNotice(remaining)
        return
      }
      const lead = LEADING_RETRY_RE.exec(remaining)
      if (lead && classifyAgentRetryNotice(lead[1]!) === 'drop') {
        this.recordDroppedNotice(lead[1]!)
        remaining = lead[2]!
        continue
      }
      this.awaitingRetryFooter = false
      this.emitOrBuffer({ kind: 'text', text: remaining })
      return
    }
  }

  recoverNoticeHold(): string {
    const held = this.noticeHold
    if (!held) return ''
    this.noticeHold = ''
    if (classifyAgentRetryNotice(held) === 'drop') {
      this.recordDroppedNotice(held)
      return ''
    }
    this.awaitingRetryFooter = false
    return held
  }

  complete(reason = 'The turn completed.'): void {
    this.terminal ??= { kind: 'completed' }
    this.clearRelay()
    this.settleCalls(reason)
  }

  abandon(reason: string): void {
    this.terminal ??= { kind: 'cancelled' }
    if (this.terminal.kind === 'cancelled') this.cancellation.abort()
    this.clearRelay()
    this.settleCalls(reason)
  }

  fail(error: Error): void {
    this.terminal ??= { kind: 'failed', error }
    this.clearRelay()
    this.events.push({ kind: 'error', error })
    this.settleCalls(error.message)
  }

  guard(signal?: AbortSignal): StreamChunk | undefined {
    if (signal?.aborted) this.abandon('The harness cancelled this request.')
    if (this.terminal?.kind === 'failed') throw this.terminal.error
    if (this.terminal?.kind === 'cancelled') return ABORTED_CHUNK
    return undefined
  }

  private settleCalls(reason: string): void {
    this.releaseSignal?.()
    this.releaseSignal = undefined
    const err = textResult(reason, true)
    for (const entry of this.calls.values()) {
      entry.pending = false
      entry.call.result.resolve(err)
    }
  }
}

export interface PumpHost {
  parkSettleMs: number
  maxContinuations: number
  continuePrompt(): Promise<AcpPromptResult>
  cancel(): void
}

export interface TokenUsageOptions {
  contextTokens?: number
  estimatedContextTokens?: number
  lastSegmentUsage?: AcpPromptResult['usage']
}

const USAGE_KEYS = [
  'inputTokens',
  'outputTokens',
  'cachedReadTokens',
  'cachedWriteTokens',
  'thoughtTokens',
  'totalTokens',
] as const

function accumulateRawUsage(
  prior: AcpPromptResult['usage'],
  next: AcpPromptResult['usage'],
): AcpPromptResult['usage'] {
  if (!prior) return next
  if (!next) return prior
  const out: NonNullable<AcpPromptResult['usage']> = {}
  for (const k of USAGE_KEYS) {
    if (prior[k] !== undefined || next[k] !== undefined)
      out[k] = (prior[k] ?? 0) + (next[k] ?? 0)
  }
  return out
}

const nonNegInt = (v?: number) => (v !== undefined && Number.isFinite(v) ? Math.max(0, Math.round(v)) : 0)
const posInt = (v?: number) => (typeof v === 'number' && Number.isFinite(v) && v > 0 ? Math.round(v) : undefined)

/** Proportionally cap `[input, cacheRead, cacheWrite]` via largest-remainder allocation. */
function capPromptBuckets(
  buckets: readonly [number, number, number],
  cap: number,
): [number, number, number] {
  const sum = buckets[0] + buckets[1] + buckets[2]
  if (sum <= cap || sum === 0) return [buckets[0], buckets[1], buckets[2]]
  if (cap <= 0) return [0, 0, 0]
  const exact = buckets.map((b) => (b / sum) * cap) as [number, number, number]
  const floors = exact.map((e, i) => Math.min(buckets[i]!, Math.floor(e))) as [number, number, number]
  let remaining = cap - (floors[0] + floors[1] + floors[2])
  for (const i of [0, 1, 2].sort((a, b) => exact[b]! - floors[b]! - (exact[a]! - floors[a]!))) {
    if (remaining <= 0) break
    if (floors[i]! < buckets[i]!) {
      floors[i]! += 1
      remaining -= 1
    }
  }
  return floors
}

/**
 * Normalize cumulative ACP turn usage into single-call Pi prompt buckets so Pi's
 * `isContextOverflow()` does not false-positive on tool-heavy turns.
 */
export function toTokenUsage(
  usage: AcpPromptResult['usage'],
  calls = 1,
  options?: TokenUsageOptions,
): TokenUsage | undefined {
  if (!usage) return undefined
  const output = nonNegInt(usage.outputTokens)
  const reasoning = posInt(usage.thoughtTokens)
  const seg = options?.lastSegmentUsage ?? usage
  const bucketsOf = (u: NonNullable<AcpPromptResult['usage']>): [number, number, number] => [
    nonNegInt(u.inputTokens),
    nonNegInt(u.cachedReadTokens),
    nonNegInt(u.cachedWriteTokens),
  ]
  const segBuckets = bucketsOf(seg)
  const segPromptSum = segBuckets[0] + segBuckets[1] + segBuckets[2]
  const promptSource = segPromptSum > 0 ? seg : usage
  const rawPrompt = segPromptSum > 0 ? segBuckets : bucketsOf(usage)

  const liveContext = posInt(options?.contextTokens) ?? posInt(options?.estimatedContextTokens)
  const promptCap =
    liveContext ?? Math.max(0, Math.round(segPromptSum / Math.max(1, calls)))
  const totalTokens = liveContext ?? promptCap + nonNegInt(seg.outputTokens)
  const [input, cacheRead, cacheWrite] = capPromptBuckets(rawPrompt, promptCap)

  return {
    inputTokens: input,
    outputTokens: output,
    ...(promptSource.cachedReadTokens !== undefined || usage.cachedReadTokens !== undefined || cacheRead > 0
      ? { cacheReadTokens: cacheRead }
      : {}),
    ...(cacheWrite > 0 ? { cacheWriteTokens: cacheWrite } : {}),
    ...(reasoning !== undefined && output > 0 ? { reasoningTokens: Math.min(output, reasoning) } : {}),
    totalTokens,
  }
}

function finishForStop(stop: string): StreamChunk {
  if (stop === 'end_turn') return { type: 'finish', reason: { kind: 'stop' } }
  if (stop === 'max_tokens') return { type: 'finish', reason: { kind: 'max-tokens' } }
  if (stop === 'cancelled')
    return {
      type: 'finish',
      reason: { kind: 'aborted', failure: { message: 'Antigravity cancelled the turn', code: 'ABORTED' } },
    }
  if (stop === 'refusal')
    return {
      type: 'finish',
      reason: { kind: 'error', failure: { message: 'Antigravity refused the request', code: 'REFUSAL' } },
    }
  return {
    type: 'finish',
    reason: { kind: 'error', failure: { message: `Antigravity stopped: ${stop}`, code: 'PROVIDER_ERROR' } },
  }
}

/** Stream one Pi model step out of a running ACP turn. */
export async function* pumpStep(
  turn: AcpTurn,
  host: PumpHost,
  signal: AbortSignal | undefined,
): AsyncGenerator<StreamChunk> {
  const cancel = () => turn.abandon('The harness cancelled this request.')
  signal?.addEventListener('abort', cancel, { once: true })
  if (signal?.aborted) cancel()
  const chunks = stepChunks(turn, host, signal)
  try {
    // Guard every yielded chunk so abort/failure takes precedence over queued chunks.
    for (;;) {
      const pre = turn.guard(signal)
      if (pre) {
        host.cancel()
        yield pre
        return
      }
      const next = await chunks.next()
      const post = turn.guard(signal)
      if (post) {
        host.cancel()
        yield post
        return
      }
      if (next.done) return
      const aborted = next.value.type === 'finish' && next.value.reason.kind === 'aborted'
      if (aborted) host.cancel()
      yield next.value
      if (aborted) return
    }
  } catch (error) {
    turn.fail(error instanceof Error ? error : new Error(String(error)))
    const interrupted = turn.guard(signal)
    if (interrupted) {
      host.cancel()
      yield interrupted
    }
  } finally {
    signal?.removeEventListener('abort', cancel)
    await chunks.return(undefined)
  }
}

async function* stepChunks(
  turn: AcpTurn,
  host: PumpHost,
  signal: AbortSignal | undefined,
): AsyncGenerator<StreamChunk> {
  let index = 0
  let open: { index: number; type: 'text' | 'reasoning'; text: string } | undefined
  const close = function* (): Generator<StreamChunk> {
    if (!open) return
    const block: ContentBlock =
      open.type === 'text'
        ? { type: 'text', text: open.text }
        : { type: 'reasoning', text: open.text }
    yield { type: 'block-end', index: open.index, block }
    open = undefined
  }
  const append = function* (type: 'text' | 'reasoning', text: string): Generator<StreamChunk> {
    if (open?.type !== type) {
      yield* close()
      open = { index: index++, type, text: '' }
      yield { type: 'block-start', index: open.index, blockType: type }
    }
    open.text += text
    yield type === 'text'
      ? { type: 'text-delta', index: open.index, text }
      : { type: 'reasoning-delta', index: open.index, text }
  }

  for (;;) {
    await turn.events.wait(signal)
    if (turn.guard(signal)) return
    if (!turn.isRelaying && turn.events.peek()?.kind !== 'text') {
      const held = turn.recoverNoticeHold()
      if (held) {
        turn.produced = true
        yield* append('text', held)
      }
    }
    const event = turn.events.shift()!
    if (event.kind === 'thought') {
      yield* append('reasoning', event.text)
    } else if (event.kind === 'text') {
      turn.produced = true
      yield* append('text', event.text)
    } else if (event.kind === 'park') {
      turn.produced = true
      yield* close()
      const batch: ParkedCall[] = [event.call]
      while (await turn.events.wait(signal, host.parkSettleMs)) {
        if (turn.events.peek()?.kind !== 'park') break
        batch.push((turn.events.shift() as Extract<TurnEvent, { kind: 'park' }>).call)
      }
      if (turn.guard(signal)) return
      for (const call of batch) {
        const blockIndex = index++
        turn.markPending(call.id)
        yield { type: 'block-start', index: blockIndex, blockType: 'tool-call' }
        yield { type: 'tool-call-delta', index: blockIndex, id: call.id, name: call.name, argumentsDelta: call.argumentsJson }
        yield {
          type: 'block-end',
          index: blockIndex,
          block: { type: 'tool-call', id: call.id, name: call.name, arguments: call.argumentsJson },
        }
      }
      turn.toolSteps++
      turn.segmentToolSteps++
      yield { type: 'finish', reason: { kind: 'tool-calls' } }
      return
    } else if (event.kind === 'done') {
      turn.usage = accumulateRawUsage(turn.usage, event.result.usage)
      const stop = event.result.stopReason
      if (stop === 'max_tokens' && !turn.isRelaying && turn.continuations < host.maxContinuations) {
        turn.continuations++
        turn.segmentToolSteps = 0
        turn.contextTokens = undefined
        turn.estimatedContextTokens = undefined
        turn.bindPrompt(host.continuePrompt())
        continue
      }
      const prematureRelay = (stop === 'end_turn' || stop === 'max_tokens') && turn.isRelaying
      yield* close()
      const segmentCalls =
        event.result.usage !== undefined ? turn.segmentToolSteps + 1 : turn.toolSteps + turn.continuations + 1
      const usage = toTokenUsage(turn.usage, segmentCalls, {
        contextTokens: turn.contextTokens,
        estimatedContextTokens: turn.estimatedContextTokens,
        lastSegmentUsage: event.result.usage ?? turn.usage,
      })
      if (usage) yield { type: 'usage', usage }
      if (prematureRelay) {
        throw new LlmError(
          'Antigravity ended the turn before retrieving relayed tool result(s)',
          'PROVIDER_ERROR',
        )
      }
      if (stop === 'end_turn' && !turn.produced) {
        throw new LlmError('Antigravity ended the turn without visible output', 'EMPTY_RESPONSE')
      }
      turn.complete()
      yield finishForStop(stop)
      return
    } else if (event.kind === 'error') {
      turn.fail(event.error)
      turn.guard(signal)
      return
    }
  }
}
