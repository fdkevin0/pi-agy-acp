import { AGENT_TOOL_PREFIX, CALL_TOOL_NAME, type BridgeContent } from './mcp-bridge.ts'
import type { BridgeTool, ContentBlock, GenerateOptions, RequestMessage } from './util.ts'

/** Kept below agy's 192,000-byte single-USER_INPUT truncation limit. */
export const REPLAY_BUDGET_BYTES = 160_000
export const PRELUDE_CHUNK_BYTES = 184_000
export const EMPTY_INPUT_CONTINUATION = 'Continue the task from the latest tool results above.'

const HISTORY_OPEN = '<pi_history>\n'
const HISTORY_CLOSE = '\n</pi_history>\n\n'
const HISTORY_OVERHEAD_BYTES = Buffer.byteLength(HISTORY_OPEN) + Buffer.byteLength(HISTORY_CLOSE) + 128
const MIN_HISTORY_BUDGET_BYTES = 1024
const TRUNCATED_TOOL_MARKER = '\n[tool result truncated to fit the context replay budget]'
const utf8Bytes = (text: string) => Buffer.byteLength(text, 'utf8')

export type AcpPromptBlock = BridgeContent
export interface ReplayPromptOptions {
  system?: string; supplementalTools?: readonly BridgeTool[]; maxHistoryBytes?: number
}

export function splitSystem(options: GenerateOptions): { system: string; messages: readonly RequestMessage[] } {
  const parts: string[] = options.system ? [options.system] : []
  let i = 0
  while (i < options.messages.length && options.messages[i]!.role === 'system') {
    const text = options.messages[i++]!.content
      .filter((b): b is Extract<ContentBlock, { type: 'text' }> => b.type === 'text')
      .map((b) => b.text).join('')
    parts.push(text)
  }
  return { system: parts.filter(Boolean).join('\n\n'), messages: options.messages.slice(i) }
}

export const bridgeSystemPrompt = (): string => [
  'You are the primary model of a Pi coding agent session. ' +
    'The harness owns the conversation, the tools, and their permissions.',
  `Every harness tool is available to you under the prefix \`${AGENT_TOOL_PREFIX}\`: ` +
    `a tool named \`X\` in the harness instructions is the tool \`${AGENT_TOOL_PREFIX}X\`. ` +
    `If \`${AGENT_TOOL_PREFIX}X\` is absent from your direct tool declarations, invoke it via ` +
    `\`${AGENT_TOOL_PREFIX}${CALL_TOOL_NAME}\` with \`{"name":"X","arguments":{...}}\`. ` +
    'Use only these tools; pass arguments exactly as their schemas define.',
  'When the opening user messages contain <system_instructions>, <harness_tool_instructions>, ' +
    'or <pi_history> blocks, treat <system_instructions> and <harness_tool_instructions> as harness ' +
    'instructions for the entire session and <pi_history> as the earlier part of this conversation; ' +
    'continue from the newest input after them without repeating completed actions. Large instructions ' +
    'may arrive split across several opening messages marked as harness instruction parts; answer each ' +
    'of those with only OK.',
].join('\n')

export function renderSessionInstructions(system: string, supplementalTools: readonly BridgeTool[] = []): string {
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

const renderBlocks = (content: readonly ContentBlock[]): string =>
  content.flatMap((b) => (b.type === 'text' ? [b.text] : b.type === 'image' ? ['[image]'] : [])).join('\n')

function renderMessage(m: RequestMessage): string {
  if (m.role === 'user') return `<user>\n${renderBlocks(m.content)}\n</user>`
  if (m.role === 'system') return `<system_update>\n${renderBlocks(m.content)}\n</system_update>`
  if (m.role === 'tool') {
    const err = m.isError === true ? ' error="true"' : ''
    return `<tool_result id="${m.toolCallId}"${err}>\n${renderBlocks(m.content)}\n</tool_result>`
  }
  const text = renderBlocks(m.content.filter((b) => b.type !== 'tool-call' && b.type !== 'reasoning'))
  const parts = text.length > 0 ? [`<assistant>\n${text}\n</assistant>`] : []
  for (const b of m.content) {
    if (b.type === 'tool-call')
      parts.push(`<tool_call id="${b.id}" name="${AGENT_TOOL_PREFIX}${b.name}">\n${b.arguments}\n</tool_call>`)
  }
  return parts.join('\n\n')
}

export const renderTranscript = (messages: readonly RequestMessage[]): string =>
  messages.map(renderMessage).filter(Boolean).join('\n\n')

function headWithinBytes(text: string, maxBytes: number): string {
  const bytes = Buffer.from(text, 'utf8')
  if (bytes.length <= maxBytes) return text
  let end = Math.max(0, maxBytes)
  while (end > 0 && (bytes[end]! & 0xc0) === 0x80) end--
  return bytes.subarray(0, end).toString('utf8')
}

function historyTranscript(history: readonly RequestMessage[], budget: number): string {
  const parts: string[] = []
  let used = 0, dropped = 0
  for (let i = history.length - 1; i >= 0; i--) {
    const m = history[i]!
    const rendered = renderMessage(m)
    const bytes = utf8Bytes(rendered) + (parts.length === 0 ? 0 : 2)
    if (used + bytes > budget) {
      if (parts.length === 0 && m.role === 'tool' && budget > MIN_HISTORY_BUDGET_BYTES) {
        const open = `<tool_result id="${m.toolCallId}"${m.isError === true ? ' error="true"' : ''}>\n`
        const close = `${TRUNCATED_TOOL_MARKER}\n</tool_result>`
        const limit = budget - utf8Bytes(open) - utf8Bytes(close)
        if (limit > 0) {
          parts.unshift(`${open}${headWithinBytes(renderBlocks(m.content), limit)}${close}`)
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
  if (dropped > 0) parts.unshift(`[Earlier ${dropped} history messages omitted to fit the context replay budget]`)
  return parts.length === 0 ? '' : `${HISTORY_OPEN}${parts.join('\n\n')}${HISTORY_CLOSE}`
}

export function openingPrompts(
  history: readonly RequestMessage[], input: readonly RequestMessage[], options: ReplayPromptOptions = {},
): AcpPromptBlock[][] {
  const preamble = renderSessionInstructions(options.system ?? '', options.supplementalTools)
  const maxBytes = options.maxHistoryBytes ?? REPLAY_BUDGET_BYTES
  const inputBlocks: AcpPromptBlock[] =
    input.length > 0 ? inputPrompt(input) : [{ type: 'text', text: EMPTY_INPUT_CONTINUATION }]
  const preambleBytes = utf8Bytes(preamble)
  const inputBytes = inputBlocks.reduce((sum, b) => sum + (b.type === 'text' ? utf8Bytes(b.text) : 0), 0)
  const buildFinal = (prefix: string): AcpPromptBlock[] => {
    const blocks: AcpPromptBlock[] = prefix.length > 0 ? [{ type: 'text', text: prefix }] : []
    if (history.length > 0) {
      const budget = Math.max(0, maxBytes - utf8Bytes(prefix) - inputBytes - HISTORY_OVERHEAD_BYTES)
      const text = historyTranscript(history, budget)
      if (text.length > 0) blocks.push({ type: 'text', text })
    }
    return blocks.concat(inputBlocks)
  }
  const singleLimit = options.maxHistoryBytes !== undefined ? maxBytes : Math.max(maxBytes, PRELUDE_CHUNK_BYTES)
  const fits = preamble.length === 0 || (history.length > 0
    ? maxBytes - preambleBytes - inputBytes - HISTORY_OVERHEAD_BYTES > MIN_HISTORY_BUDGET_BYTES
    : preambleBytes + inputBytes <= singleLimit)
  if (fits) return [buildFinal(preamble)]

  const chunks: string[] = []
  for (let rest = preamble; rest.length > 0;) {
    if (utf8Bytes(rest) <= PRELUDE_CHUNK_BYTES) { chunks.push(rest); break }
    let head = headWithinBytes(rest, PRELUDE_CHUNK_BYTES)
    const nl = head.lastIndexOf('\n')
    if (nl > head.length / 2) head = head.slice(0, nl + 1)
    chunks.push(head)
    rest = rest.slice(head.length)
  }
  return [
    ...chunks.map((text, i): AcpPromptBlock[] => [{
      type: 'text',
      text: `${text}\n[Harness instructions part ${i + 1} of ${chunks.length}. ${
        i + 1 < chunks.length
          ? 'More harness instructions follow.'
          : 'The conversation history and the newest input arrive in the next message.'
      } Reply with only OK and do not call any tools.]`,
    }]),
    buildFinal(''),
  ]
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
      const text = renderMessage(m)
      if (text.length > 0) blocks.push({ type: 'text', text })
    }
  }
  return blocks.length > 0 ? blocks : [{ type: 'text', text: 'Continue.' }]
}
