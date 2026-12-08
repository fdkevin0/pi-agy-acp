import { AGENT_TOOL_PREFIX, CALL_TOOL_NAME } from './mcp-bridge.ts'
import type { ContentBlock, GenerateOptions, RequestMessage } from './protocol.ts'

/** Kept below agy's 192,000-byte single-USER_INPUT truncation limit. */
export const REPLAY_BUDGET_BYTES = 160_000
export const PRELUDE_CHUNK_BYTES = 184_000
export const EMPTY_INPUT_CONTINUATION =
  'Continue the task from the latest tool results above.'

const HISTORY_OPEN = '<pi_history>\n'
const HISTORY_CLOSE = '\n</pi_history>\n\n'
const HISTORY_OVERHEAD_BYTES =
  Buffer.byteLength(HISTORY_OPEN) + Buffer.byteLength(HISTORY_CLOSE) + 128
const MIN_HISTORY_BUDGET_BYTES = 1024

export type AcpPromptBlock =
  | { type: 'text'; text: string }
  | { type: 'image'; data: string; mimeType: string }

export interface SplitRequest {
  system: string
  messages: readonly RequestMessage[]
}

export interface SupplementalTool {
  name: string
  description: string
  inputSchema: Record<string, unknown>
}

export interface ReplayPromptOptions {
  system?: string
  supplementalTools?: readonly SupplementalTool[]
  maxHistoryBytes?: number
}

const utf8Bytes = (text: string) => Buffer.byteLength(text, 'utf8')

export function textOf(content: readonly ContentBlock[]): string {
  return content
    .filter((b): b is Extract<ContentBlock, { type: 'text' }> => b.type === 'text')
    .map((b) => b.text)
    .join('')
}

export function splitSystem(options: GenerateOptions): SplitRequest {
  const parts: string[] = []
  if (options.system) parts.push(options.system)
  let index = 0
  while (index < options.messages.length && options.messages[index]!.role === 'system') {
    parts.push(textOf(options.messages[index]!.content))
    index++
  }
  return { system: parts.filter(Boolean).join('\n\n'), messages: options.messages.slice(index) }
}

export function bridgeSystemPrompt(): string {
  return [
    'You are the primary model of a Pi coding agent session. The harness owns the conversation, the tools, and their permissions.',
    `Every harness tool is available to you under the prefix \`${AGENT_TOOL_PREFIX}\`: a tool named \`X\` in the harness instructions is the tool \`${AGENT_TOOL_PREFIX}X\`. If \`${AGENT_TOOL_PREFIX}X\` is absent from your direct tool declarations, invoke it via \`${AGENT_TOOL_PREFIX}${CALL_TOOL_NAME}\` with \`{"name":"X","arguments":{...}}\`. Use only these tools; pass arguments exactly as their schemas define.`,
    'When the opening user messages contain <system_instructions>, <harness_tool_instructions>, or <pi_history> blocks, treat <system_instructions> and <harness_tool_instructions> as harness instructions for the entire session and <pi_history> as the earlier part of this conversation; continue from the newest input after them without repeating completed actions. Large instructions may arrive split across several opening messages marked as harness instruction parts; answer each of those with only OK.',
  ].join('\n')
}

export function renderSessionInstructions(
  system: string,
  supplementalTools: readonly SupplementalTool[] = [],
): string {
  const sections: string[] = []
  if (system.length > 0) sections.push(`<system_instructions>\n${system}\n</system_instructions>`)
  if (supplementalTools.length > 0) {
    const entries = supplementalTools.map((t) =>
      JSON.stringify({ name: t.name, description: t.description, parameters: t.inputSchema }),
    )
    sections.push(`<harness_tool_instructions>\n${entries.join('\n')}\n</harness_tool_instructions>`)
  }
  return sections.length > 0 ? `${sections.join('\n\n')}\n\n` : ''
}

function renderBlocks(content: readonly ContentBlock[]): string {
  return content
    .flatMap((b) => (b.type === 'text' ? [b.text] : b.type === 'image' ? ['[image]'] : []))
    .join('\n')
}

export function renderTranscript(messages: readonly RequestMessage[]): string {
  const lines: string[] = []
  for (const m of messages) {
    if (m.role === 'user') lines.push(`<user>\n${renderBlocks(m.content)}\n</user>`)
    else if (m.role === 'system')
      lines.push(`<system_update>\n${renderBlocks(m.content)}\n</system_update>`)
    else if (m.role === 'tool')
      lines.push(
        `<tool_result id="${m.toolCallId}"${m.isError === true ? ' error="true"' : ''}>\n${renderBlocks(m.content)}\n</tool_result>`,
      )
    else if (m.role === 'assistant') {
      const text = renderBlocks(m.content.filter((b) => b.type !== 'tool-call' && b.type !== 'reasoning'))
      if (text.length > 0) lines.push(`<assistant>\n${text}\n</assistant>`)
      for (const b of m.content) {
        if (b.type === 'tool-call')
          lines.push(`<tool_call id="${b.id}" name="${AGENT_TOOL_PREFIX}${b.name}">\n${b.arguments}\n</tool_call>`)
      }
    }
  }
  return lines.join('\n\n')
}

export function promptTextBytes(blocks: readonly AcpPromptBlock[]): number {
  return blocks.reduce((sum, b) => sum + (b.type === 'text' ? utf8Bytes(b.text) : 0), 0)
}

function liveInputBlocks(input: readonly RequestMessage[]): AcpPromptBlock[] {
  return input.length > 0 ? inputPrompt(input) : [{ type: 'text', text: EMPTY_INPUT_CONTINUATION }]
}

function buildReplayPrompt(
  history: readonly RequestMessage[],
  preamble: string,
  preambleBytes: number,
  inputBlocks: readonly AcpPromptBlock[],
  inputBytes: number,
  maxBytes: number,
): AcpPromptBlock[] {
  const blocks: AcpPromptBlock[] = []
  if (preamble.length > 0) blocks.push({ type: 'text', text: preamble })
  if (history.length > 0) {
    const text = historyTranscript(
      history,
      Math.max(0, maxBytes - preambleBytes - inputBytes - HISTORY_OVERHEAD_BYTES),
    )
    if (text.length > 0) blocks.push({ type: 'text', text })
  }
  blocks.push(...inputBlocks)
  return blocks
}

export function replayPrompt(
  history: readonly RequestMessage[],
  input: readonly RequestMessage[],
  options: ReplayPromptOptions = {},
): AcpPromptBlock[] {
  const preamble = renderSessionInstructions(options.system ?? '', options.supplementalTools)
  const inputBlocks = liveInputBlocks(input)
  return buildReplayPrompt(
    history,
    preamble,
    utf8Bytes(preamble),
    inputBlocks,
    promptTextBytes(inputBlocks),
    options.maxHistoryBytes ?? REPLAY_BUDGET_BYTES,
  )
}

export function instructionPreludes(instructions: string): AcpPromptBlock[][] {
  const parts: string[] = []
  let rest = instructions
  while (utf8Bytes(rest) > PRELUDE_CHUNK_BYTES) {
    let head = headWithinBytes(rest, PRELUDE_CHUNK_BYTES)
    const nl = head.lastIndexOf('\n')
    if (nl > head.length / 2) head = head.slice(0, nl + 1)
    parts.push(head)
    rest = rest.slice(head.length)
  }
  if (rest.length > 0) parts.push(rest)
  return parts.map((text, i) => [
    {
      type: 'text' as const,
      text: `${text}\n[Harness instructions part ${i + 1} of ${parts.length}. ${
        i + 1 < parts.length
          ? 'More harness instructions follow.'
          : 'The conversation history and the newest input arrive in the next message.'
      } Reply with only OK and do not call any tools.]`,
    },
  ])
}

export function openingPrompts(
  history: readonly RequestMessage[],
  input: readonly RequestMessage[],
  options: ReplayPromptOptions = {},
): AcpPromptBlock[][] {
  const preamble = renderSessionInstructions(options.system ?? '', options.supplementalTools)
  const maxBytes = options.maxHistoryBytes ?? REPLAY_BUDGET_BYTES
  const inputBlocks = liveInputBlocks(input)
  const preambleBytes = utf8Bytes(preamble)
  const inputBytes = promptTextBytes(inputBlocks)
  const singleLimit =
    options.maxHistoryBytes !== undefined ? maxBytes : Math.max(maxBytes, PRELUDE_CHUNK_BYTES)
  const fits =
    preamble.length === 0 ||
    (history.length > 0
      ? maxBytes - preambleBytes - inputBytes - HISTORY_OVERHEAD_BYTES > MIN_HISTORY_BUDGET_BYTES
      : preambleBytes + inputBytes <= singleLimit)
  if (fits)
    return [buildReplayPrompt(history, preamble, preambleBytes, inputBlocks, inputBytes, maxBytes)]
  return [
    ...instructionPreludes(preamble),
    buildReplayPrompt(history, '', 0, inputBlocks, inputBytes, maxBytes),
  ]
}

function historyTranscript(history: readonly RequestMessage[], budget: number): string {
  const parts: string[] = []
  let used = 0
  let dropped = 0
  for (let i = history.length - 1; i >= 0; i--) {
    const message = history[i]!
    const rendered = renderTranscript([message])
    const bytes = utf8Bytes(rendered) + (parts.length === 0 ? 0 : 2)
    if (used + bytes > budget) {
      if (parts.length === 0 && message.role === 'tool' && budget > 1024) {
        const truncated = truncatedToolTranscript(message, budget)
        if (truncated !== undefined) {
          parts.unshift(truncated)
          dropped = i
          break
        }
      }
      dropped = i + 1
      break
    }
    parts.unshift(rendered)
    used += bytes
  }
  if (dropped > 0)
    parts.unshift(`[Earlier ${dropped} history messages omitted to fit the context replay budget]`)
  return parts.length === 0 ? '' : `${HISTORY_OPEN}${parts.join('\n\n')}${HISTORY_CLOSE}`
}

function truncatedToolTranscript(
  message: Extract<RequestMessage, { role: 'tool' }>,
  budget: number,
): string | undefined {
  const marker = '\n[tool result truncated to fit the context replay budget]'
  const shellBytes = utf8Bytes(renderTranscript([{ ...message, content: [] }])) + utf8Bytes(marker)
  const limit = budget - shellBytes
  if (limit <= 0) return undefined
  const text = `${headWithinBytes(renderBlocks(message.content), limit)}${marker}`
  const rendered = renderTranscript([{ ...message, content: [{ type: 'text', text }] }])
  return utf8Bytes(rendered) <= budget ? rendered : undefined
}

function headWithinBytes(text: string, maxBytes: number): string {
  const bytes = Buffer.from(text, 'utf8')
  if (bytes.length <= maxBytes) return text
  let end = Math.max(0, maxBytes)
  while (end > 0 && (bytes[end]! & 0xc0) === 0x80) end--
  return bytes.subarray(0, end).toString('utf8')
}

export function inputPrompt(input: readonly RequestMessage[]): AcpPromptBlock[] {
  const blocks: AcpPromptBlock[] = []
  for (const m of input) {
    if (m.role === 'user') {
      for (const b of m.content) {
        if (b.type === 'text' && b.text.length > 0) blocks.push({ type: 'text', text: b.text })
        else if (b.type === 'image') blocks.push({ type: 'image', data: b.data, mimeType: b.mimeType })
      }
    } else {
      const text = renderTranscript([m])
      if (text.length > 0) blocks.push({ type: 'text', text })
    }
  }
  return blocks.length > 0 ? blocks : [{ type: 'text', text: 'Continue.' }]
}
