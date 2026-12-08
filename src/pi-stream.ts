import {
  calculateCost,
  createAssistantMessageEventStream,
  getCurrentTools,
  getSystemMessageText,
  renderSystemMessageUpdate,
  ToolCallArgumentsStream,
} from '@earendil-works/pi-ai'
import type {
  Api,
  AssistantMessage,
  Message,
  Model,
  SimpleStreamOptions,
  TranscriptContext,
} from '@earendil-works/pi-ai'
import {
  LlmError,
  type ContentBlock,
  type GenerateOptions,
  type LlmErrorCode,
  type RequestMessage,
  type StreamChunk,
} from './protocol.ts'
import { digest, isRecord } from './util.ts'

export interface StreamRuntime {
  stream(options: GenerateOptions): AsyncIterable<StreamChunk>
}

export function requestMessages(messages: Message[]): RequestMessage[] {
  let leadingSystem = true
  return messages.flatMap<RequestMessage>((message) => {
    const id = digest(message)
    if (message.role === 'system') {
      const text = leadingSystem
        ? getSystemMessageText(message)
        : renderSystemMessageUpdate(message)
      return !leadingSystem && text.trim().length === 0
        ? []
        : { id, role: 'system', content: [{ type: 'text', text }] }
    }
    leadingSystem = false
    const content: ContentBlock[] =
      typeof message.content === 'string'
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

function formatErrorMessage(
  message: string | undefined,
  code?: LlmErrorCode,
): string | undefined {
  if (code === 'CONTEXT_WINDOW_EXCEEDED' && !/context_length_exceeded/i.test(message ?? ''))
    return `context_length_exceeded: ${message ?? ''}`
  if (code === 'QUOTA' && !/quota exceeded|insufficient_quota/i.test(message ?? ''))
    return `quota exceeded: ${message ?? ''}`
  return message
}

function assertPayload(cond: boolean, message: string): asserts cond {
  if (!cond) throw new LlmError(message, 'INVALID_PAYLOAD')
}

function validateReplacement(
  replacement: unknown,
  original: GenerateOptions,
  options: SimpleStreamOptions,
): GenerateOptions {
  assertPayload(isRecord(replacement), 'onPayload must return a payload object or undefined')
  assertPayload(
    typeof replacement.model === 'string' && replacement.model.trim().length > 0,
    'onPayload replacement must include a non-empty string model',
  )
  assertPayload(Array.isArray(replacement.messages), 'onPayload replacement must include a messages array')
  assertPayload(
    replacement.tools === undefined || Array.isArray(replacement.tools),
    'onPayload replacement tools must be an array when provided',
  )
  assertPayload(
    replacement.system === undefined || typeof replacement.system === 'string',
    'onPayload replacement system must be a string when provided',
  )
  assertPayload(
    replacement.reasoningEffort === undefined || typeof replacement.reasoningEffort === 'string',
    'onPayload replacement reasoningEffort must be a string when provided',
  )
  return {
    model: replacement.model,
    messages: replacement.messages as GenerateOptions['messages'],
    system: replacement.system,
    tools:
      replacement.tools === undefined
        ? original.tools
        : (replacement.tools as GenerateOptions['tools']),
    reasoningEffort: replacement.reasoningEffort,
    sessionId: options.sessionId,
    signal: options.signal,
  }
}

const REASONING_MAP: Record<string, string | undefined> = {
  off: undefined,
  minimal: 'low',
  low: 'low',
  medium: 'medium',
  high: 'high',
  xhigh: 'xhigh',
  max: 'max',
}

export function streamPi(
  runtime: StreamRuntime,
  model: Model<Api>,
  context: TranscriptContext,
  options: SimpleStreamOptions = {},
) {
  const stream = createAssistantMessageEventStream()
  const message: AssistantMessage = {
    role: 'assistant',
    api: model.api,
    provider: model.provider,
    model: model.id,
    timestamp: Date.now(),
    stopReason: 'pending',
    content: [],
    usage: {
      input: 0,
      output: 0,
      cacheRead: 0,
      cacheWrite: 0,
      totalTokens: 0,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
    },
  }
  void (async () => {
    try {
      let request: GenerateOptions = {
        model: model.id,
        messages: requestMessages(context.messages),
        tools: getCurrentTools(context.messages).map((t) => ({
          name: t.name,
          description: t.description,
          parameters: t.parameters as Record<string, unknown>,
        })),
        sessionId: options.sessionId,
        signal: options.signal,
        reasoningEffort: REASONING_MAP[options.reasoning ?? 'off'],
      }
      const replacement = await options.onPayload?.(request, model)
      if (replacement !== undefined) request = validateReplacement(replacement, request, options)

      stream.push({ type: 'start', partial: message })
      let finish: Extract<StreamChunk, { type: 'finish' }> | undefined
      let responseReported = false
      const toolArguments = new Map<number, ToolCallArgumentsStream>()

      for await (const chunk of runtime.stream(request)) {
        if (!responseReported && !(chunk.type === 'finish' && chunk.reason.kind === 'aborted')) {
          await options.onResponse?.({ status: 200, headers: {} }, model)
          responseReported = true
        }
        await options.onProviderStreamEvent?.(chunk, model)
        if (chunk.type === 'usage') {
          const u = chunk.usage
          Object.assign(message.usage, {
            input: u.inputTokens,
            output: u.outputTokens,
            cacheRead: u.cacheReadTokens ?? 0,
            cacheWrite: u.cacheWriteTokens ?? 0,
            reasoning: u.reasoningTokens,
            totalTokens: u.totalTokens,
          })
          calculateCost(model, message.usage)
        } else if (chunk.type === 'block-start') {
          if (chunk.blockType === 'tool-call') continue
          const thinking = chunk.blockType === 'reasoning'
          message.content[chunk.index] = thinking
            ? { type: 'thinking', thinking: '' }
            : { type: 'text', text: '' }
          stream.push({
            type: thinking ? 'thinking_start' : 'text_start',
            contentIndex: chunk.index,
            partial: message,
          })
        } else if (chunk.type === 'text-delta' || chunk.type === 'reasoning-delta') {
          const block = message.content[chunk.index]!
          if (block.type === 'text') block.text += chunk.text
          else if (block.type === 'thinking') block.thinking += chunk.text
          stream.push({
            type: chunk.type === 'text-delta' ? 'text_delta' : 'thinking_delta',
            contentIndex: chunk.index,
            delta: chunk.text,
            partial: message,
          })
        } else if (chunk.type === 'tool-call-delta') {
          let args = toolArguments.get(chunk.index)
          if (!args) {
            args = new ToolCallArgumentsStream()
            toolArguments.set(chunk.index, args)
            message.content[chunk.index] = {
              type: 'toolCall',
              id: chunk.id,
              name: chunk.name,
              arguments: {},
            }
            stream.push({ type: 'toolcall_start', contentIndex: chunk.index, partial: message })
          }
          const block = message.content[chunk.index]!
          if (block.type === 'toolCall') block.arguments = args.append(chunk.argumentsDelta)
          stream.push({
            type: 'toolcall_delta',
            contentIndex: chunk.index,
            delta: chunk.argumentsDelta,
            partial: message,
          })
        } else if (chunk.type === 'block-end') {
          const block = message.content[chunk.index]!
          if (block.type === 'toolCall') {
            const args = toolArguments.get(chunk.index)!
            if (chunk.block.type === 'tool-call') args.replace(chunk.block.arguments)
            Object.assign(block, args.finish())
            stream.push({ type: 'toolcall_end', contentIndex: chunk.index, toolCall: block, partial: message })
          } else {
            stream.push({
              type: block.type === 'thinking' ? 'thinking_end' : 'text_end',
              contentIndex: chunk.index,
              content: block.type === 'thinking' ? block.thinking : block.text,
              partial: message,
            })
          }
        } else if (chunk.type === 'finish') {
          finish = chunk
        }
      }

      // Drain generator before publishing completion so runtime cleanup finishes before the next Pi step.
      if (!finish) throw new Error('ACP stream ended without a finish event')
      const kind = finish.reason.kind
      if (kind === 'aborted' || kind === 'error') {
        message.stopReason = kind
        message.errorMessage = formatErrorMessage(
          finish.reason.failure?.message,
          finish.reason.failure?.code,
        )
        stream.push({ type: 'error', reason: kind, error: message })
      } else {
        message.stopReason =
          kind === 'tool-calls' ? 'toolUse' : kind === 'max-tokens' ? 'length' : 'stop'
        stream.push({ type: 'done', reason: message.stopReason, message })
      }
    } catch (error) {
      message.stopReason = options.signal?.aborted ? 'aborted' : 'error'
      message.errorMessage = formatErrorMessage(
        error instanceof Error ? error.message : String(error),
        error instanceof LlmError ? error.code : undefined,
      )
      stream.push({ type: 'error', reason: message.stopReason, error: message })
    } finally {
      stream.end()
    }
  })()
  return stream
}
