import {
  calculateCost, createAssistantMessageEventStream, getCurrentTools, getSystemMessageText, renderSystemMessageUpdate,
} from '@earendil-works/pi-ai'
import type {
  Api, AssistantMessage, Message, Model, SimpleStreamOptions, ToolCall, TranscriptContext,
} from '@earendil-works/pi-ai'
import {
  LlmError, digest, isRecord, type ContentBlock, type GenerateOptions, type LlmErrorCode,
  type RequestMessage, type TokenUsage,
} from './util.ts'

export type { GenerateOptions, TokenUsage }
export type TurnChunk =
  | { type: 'text' | 'reasoning'; text: string }
  | { type: 'tool-call'; id: string; name: string; arguments: Record<string, unknown> }
  | { type: 'usage'; usage: TokenUsage }
  | {
      type: 'finish'
      reason: {
        kind: 'stop' | 'tool-calls' | 'max-tokens' | 'aborted' | 'error'
        failure?: { message: string; code: LlmErrorCode }
      }
    }
export interface StreamRuntime { stream(options: GenerateOptions): AsyncIterable<TurnChunk> }

export function requestMessages(messages: Message[]): RequestMessage[] {
  let leadingSystem = true
  return messages.flatMap<RequestMessage>((message) => {
    const id = digest(message)
    if (message.role === 'system') {
      const text = leadingSystem ? getSystemMessageText(message) : renderSystemMessageUpdate(message)
      return !leadingSystem && text.trim().length === 0 ? [] : { id, role: 'system', content: [{ type: 'text', text }] }
    }
    leadingSystem = false
    const content: ContentBlock[] = typeof message.content === 'string'
      ? [{ type: 'text', text: message.content }]
      : message.content.map((b) =>
          b.type === 'thinking'
            ? { type: 'reasoning', text: b.thinking }
            : b.type === 'toolCall'
              ? { type: 'tool-call', id: b.id, name: b.name, arguments: JSON.stringify(b.arguments) }
              : b,
        )
    if (message.role === 'toolResult')
      return { id, role: 'tool', toolCallId: message.toolCallId, isError: message.isError, content }
    if (message.role === 'assistant')
      return { id, role: 'assistant', source: { kind: 'model', provider: message.provider }, content }
    return { id, role: 'user', content }
  })
}

function formatErrorMessage(message: string | undefined, code?: LlmErrorCode): string | undefined {
  if (code === 'CONTEXT_WINDOW_EXCEEDED' && !/context_length_exceeded/i.test(message ?? ''))
    return `context_length_exceeded: ${message ?? ''}`
  if (code === 'QUOTA' && !/quota exceeded|insufficient_quota/i.test(message ?? ''))
    return `quota exceeded: ${message ?? ''}`
  return message
}

function validateReplacement(r: unknown, original: GenerateOptions, options: SimpleStreamOptions): GenerateOptions {
  if (!isRecord(r)) throw new LlmError('onPayload must return a payload object or undefined', 'INVALID_PAYLOAD')
  const checks: [boolean, string][] = [
    [typeof r.model === 'string' && r.model.trim().length > 0,
      'onPayload replacement must include a non-empty string model'],
    [Array.isArray(r.messages), 'onPayload replacement must include a messages array'],
    [r.tools === undefined || Array.isArray(r.tools), 'onPayload replacement tools must be an array when provided'],
    [r.system === undefined || typeof r.system === 'string',
      'onPayload replacement system must be a string when provided'],
    [r.reasoningEffort === undefined || typeof r.reasoningEffort === 'string',
      'onPayload replacement reasoningEffort must be a string when provided'],
  ]
  for (const [ok, msg] of checks) if (!ok) throw new LlmError(msg, 'INVALID_PAYLOAD')
  return {
    model: r.model as string,
    messages: r.messages as GenerateOptions['messages'],
    system: r.system as string | undefined,
    tools: r.tools === undefined ? original.tools : (r.tools as GenerateOptions['tools']),
    reasoningEffort: r.reasoningEffort as string | undefined,
    sessionId: options.sessionId,
    signal: options.signal,
  }
}

export function streamPi(
  runtime: StreamRuntime, model: Model<Api>, context: TranscriptContext, options: SimpleStreamOptions = {},
) {
  const stream = createAssistantMessageEventStream()
  const zeroCost = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 }
  const message: AssistantMessage = {
    role: 'assistant', api: model.api, provider: model.provider, model: model.id,
    timestamp: Date.now(), stopReason: 'pending', content: [],
    usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: zeroCost },
  }
  void (async () => {
    try {
      const reasoning = options.reasoning ?? 'off'
      const tools = getCurrentTools(context.messages).map((t) => ({
        name: t.name, description: t.description, parameters: t.parameters as Record<string, unknown>,
      }))
      let request: GenerateOptions = {
        model: model.id, messages: requestMessages(context.messages), tools,
        sessionId: options.sessionId, signal: options.signal,
        reasoningEffort: reasoning === 'off' ? undefined : reasoning === 'minimal' ? 'low' : reasoning,
      }
      const replacement = await options.onPayload?.(request, model)
      if (replacement !== undefined) request = validateReplacement(replacement, request, options)

      stream.push({ type: 'start', partial: message })
      let finish: Extract<TurnChunk, { type: 'finish' }> | undefined
      let responseReported = false
      let open: { index: number; type: 'text' | 'thinking' } | undefined
      const closeOpen = () => {
        if (!open) return
        const block = message.content[open.index]!
        if (block.type === 'thinking' || block.type === 'text') {
          const isThinking = block.type === 'thinking'
          stream.push({
            type: isThinking ? 'thinking_end' : 'text_end',
            contentIndex: open.index,
            content: isThinking ? block.thinking : block.text,
            partial: message,
          })
        }
        open = undefined
      }

      for await (const chunk of runtime.stream(request)) {
        if (!responseReported && !(chunk.type === 'finish' && chunk.reason.kind === 'aborted')) {
          await options.onResponse?.({ status: 200, headers: {} }, model)
          responseReported = true
        }
        await options.onProviderStreamEvent?.(chunk, model)
        if (chunk.type === 'usage') {
          const u = chunk.usage
          Object.assign(message.usage, {
            input: u.inputTokens, output: u.outputTokens, cacheRead: u.cacheReadTokens ?? 0,
            cacheWrite: u.cacheWriteTokens ?? 0, reasoning: u.reasoningTokens, totalTokens: u.totalTokens,
          })
          calculateCost(model, message.usage)
        } else if (chunk.type === 'text' || chunk.type === 'reasoning') {
          const kind = chunk.type === 'reasoning' ? 'thinking' : 'text'
          const isThinking = kind === 'thinking'
          if (open?.type !== kind) {
            closeOpen()
            const index = message.content.length
            message.content.push(isThinking ? { type: 'thinking', thinking: '' } : { type: 'text', text: '' })
            open = { index, type: kind }
            stream.push({ type: isThinking ? 'thinking_start' : 'text_start', contentIndex: index, partial: message })
          }
          const block = message.content[open.index]!
          if (block.type === 'thinking') block.thinking += chunk.text
          else if (block.type === 'text') block.text += chunk.text
          stream.push({
            type: isThinking ? 'thinking_delta' : 'text_delta',
            contentIndex: open.index, delta: chunk.text, partial: message,
          })
        } else if (chunk.type === 'tool-call') {
          closeOpen()
          const index = message.content.length
          const args = chunk.arguments as ToolCall['arguments']
          const block: ToolCall = { type: 'toolCall', id: chunk.id, name: chunk.name, arguments: args }
          message.content.push(block)
          stream.push({ type: 'toolcall_start', contentIndex: index, partial: message })
          stream.push({
            type: 'toolcall_delta', contentIndex: index, delta: JSON.stringify(chunk.arguments), partial: message,
          })
          stream.push({ type: 'toolcall_end', contentIndex: index, toolCall: block, partial: message })
        } else if (chunk.type === 'finish') {
          if (chunk.reason.kind !== 'aborted' && chunk.reason.kind !== 'error') closeOpen()
          finish = chunk
        }
      }

      // Drain generator before publishing completion so runtime cleanup finishes before the next Pi step.
      if (!finish) throw new Error('ACP stream ended without a finish event')
      const kind = finish.reason.kind
      if (kind === 'aborted' || kind === 'error') {
        message.stopReason = kind
        message.errorMessage = formatErrorMessage(finish.reason.failure?.message, finish.reason.failure?.code)
        stream.push({ type: 'error', reason: kind, error: message })
      } else {
        message.stopReason = kind === 'tool-calls' ? 'toolUse' : kind === 'max-tokens' ? 'length' : 'stop'
        stream.push({ type: 'done', reason: message.stopReason, message })
      }
    } catch (error) {
      message.stopReason = options.signal?.aborted ? 'aborted' : 'error'
      const msg = error instanceof Error ? error.message : String(error)
      message.errorMessage = formatErrorMessage(msg, error instanceof LlmError ? error.code : undefined)
      stream.push({ type: 'error', reason: message.stopReason, error: message })
    } finally { stream.end() }
  })()
  return stream
}
