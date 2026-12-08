import type {
  AcpPermissionOutcome,
  AcpPermissionRequest,
  AcpSessionUpdate,
} from './acp-process.ts'
import { AWAIT_TOOL_NAME, CALL_TOOL_NAME, MCP_SERVER_NAME } from './mcp-bridge.ts'
import { isRecord } from './util.ts'

export interface ReportedToolCall {
  kind?: string
  serverName?: string
  toolName?: string
  conflict?: boolean
}

export interface PermissionContext {
  sessionId: string | undefined
  turnActive: boolean
  reportedToolCalls: ReadonlyMap<string, ReportedToolCall> | undefined
  advertisedTools: ReadonlySet<string> | ReadonlyMap<string, unknown> | undefined
  hasHandshake: boolean
}

export interface PermissionDecision {
  outcome: AcpPermissionOutcome
  refusalReason?: string
}

const nonEmpty = (v: unknown): string | undefined =>
  typeof v === 'string' && v.length > 0 ? v : undefined

function reconcile(values: readonly unknown[]): { value?: string; conflict: boolean } {
  let value: string | undefined
  let conflict = false
  for (const raw of values) {
    const candidate = nonEmpty(raw)
    if (candidate === undefined) continue
    if (value === undefined) value = candidate
    else if (value !== candidate) conflict = true
  }
  return { ...(value !== undefined ? { value } : {}), conflict }
}

/**
 * Extract structured `(serverName, toolName)` from `session/update` or
 * `session/request_permission`, ignoring untrusted `title` and `rawInput`.
 */
export function structuredToolMeta(
  toolCall: AcpPermissionRequest['toolCall'],
): { serverName?: string; toolName?: string; conflict?: boolean } {
  const meta = toolCall?._meta
  const server = reconcile([
    toolCall?.mcpServerName,
    meta?.mcpServerName,
    meta?.serverName,
    meta?.server,
  ])
  const tool = reconcile([
    toolCall?.mcpToolName,
    meta?.mcpToolName,
    meta?.toolName,
    meta?.tool,
  ])
  const flat = nonEmpty(toolCall?.name)
  if (flat === undefined) {
    return {
      ...(server.value !== undefined ? { serverName: server.value } : {}),
      ...(tool.value !== undefined ? { toolName: tool.value } : {}),
      ...(server.conflict || tool.conflict ? { conflict: true } : {}),
    }
  }
  const candidateServer = server.value ?? MCP_SERVER_NAME
  const prefix = `mcp_${candidateServer}_`
  const hasPrefix = flat.startsWith(prefix) && flat.length > prefix.length
  const flatTool = hasPrefix ? flat.slice(prefix.length) : flat
  const hasExplicit = server.value !== undefined || tool.value !== undefined
  const conflict =
    server.conflict ||
    tool.conflict ||
    (hasExplicit && (!hasPrefix || (tool.value !== undefined && tool.value !== flatTool)))
  return {
    serverName: server.value ?? (hasPrefix ? candidateServer : `non-pi:${flat}`),
    toolName: tool.value ?? flatTool,
    ...(conflict ? { conflict: true } : {}),
  }
}

export function recordReportedToolCall(
  conv: { reportedToolCalls: Map<string, ReportedToolCall> },
  update: AcpSessionUpdate,
): 'created' | 'merged' | 'conflict' | undefined {
  if (
    (update.sessionUpdate !== 'tool_call' && update.sessionUpdate !== 'tool_call_update') ||
    typeof update.toolCallId !== 'string' ||
    update.toolCallId.length === 0
  )
    return
  const meta = structuredToolMeta(update)
  const existing = conv.reportedToolCalls.get(update.toolCallId)
  const merged: ReportedToolCall = existing ? { ...existing } : {}
  let conflict = meta.conflict === true
  const fields: readonly [keyof Omit<ReportedToolCall, 'conflict'>, string | undefined][] = [
    ['kind', typeof update.kind === 'string' ? update.kind : undefined],
    ['serverName', meta.serverName],
    ['toolName', meta.toolName],
  ]
  for (const [key, next] of fields) {
    if (next === undefined) continue
    if (merged[key] !== undefined && merged[key] !== next) conflict = true
    else merged[key] = next
  }
  if (conflict) merged.conflict = true
  conv.reportedToolCalls.set(update.toolCallId, merged)
  return conflict ? 'conflict' : existing ? 'merged' : 'created'
}

export function isEmptyInput(rawInput: unknown): boolean {
  if (rawInput === undefined || rawInput === null) return true
  if (typeof rawInput === 'string') return rawInput.trim().length === 0
  if (Array.isArray(rawInput)) return rawInput.length === 0
  return isRecord(rawInput) && Object.keys(rawInput).length === 0
}

/** Fail-closed permission gate: grants `allow_once` only for verified `pi` MCP calls. */
export function decidePermission(
  request: AcpPermissionRequest,
  ctx: PermissionContext,
): PermissionDecision {
  const pick = (kind: string): AcpPermissionOutcome | undefined => {
    if (!Array.isArray(request.options)) return undefined
    const opt = request.options.find(
      (o) => isRecord(o) && o.kind === kind && typeof o.optionId === 'string',
    )
    return opt ? { outcome: 'selected', optionId: opt.optionId } : undefined
  }
  const reject = (refusalReason: string): PermissionDecision => ({
    outcome: pick('reject_once') ?? { outcome: 'cancelled' },
    refusalReason,
  })
  const allow = (): PermissionDecision => ({
    outcome: pick('allow_once') ?? { outcome: 'cancelled' },
  })

  if (!ctx.sessionId || request.sessionId !== ctx.sessionId) return reject('session mismatch')
  if (!ctx.turnActive) return reject('no live turn')
  const toolCallId = request.toolCall?.toolCallId
  if (typeof toolCallId !== 'string' || toolCallId.length === 0)
    return reject('missing toolCallId')

  const reported = ctx.reportedToolCalls?.get(toolCallId)
  const claimed = structuredToolMeta(request.toolCall)
  if (claimed.conflict) return reject('conflicting tool metadata in permission request')

  if (!reported) {
    if (claimed.serverName !== undefined || claimed.toolName !== undefined)
      return reject(`tool call ${toolCallId} was never reported by the agent`)
    if (request.toolCall?.kind === 'other' && isEmptyInput(request.toolCall.rawInput)) {
      return ctx.hasHandshake
        ? allow()
        : reject('identity-less probe without a completed MCP handshake')
    }
    return reject('missing structured tool metadata')
  }
  if (reported.conflict)
    return reject(`reported identity of tool call ${toolCallId} conflicts across agent updates`)
  if (claimed.serverName !== undefined && claimed.serverName !== reported.serverName)
    return reject('MCP server name conflict')
  if (claimed.toolName !== undefined && claimed.toolName !== reported.toolName)
    return reject('tool name conflict')
  if (reported.serverName !== MCP_SERVER_NAME)
    return reject(`unknown MCP server ${reported.serverName ?? '(none)'}`)
  const allowed =
    reported.toolName !== undefined &&
    (ctx.advertisedTools?.has(reported.toolName) === true ||
      reported.toolName === AWAIT_TOOL_NAME ||
      reported.toolName === CALL_TOOL_NAME)
  if (!allowed)
    return reject(`tool is not offered to this session: ${reported.toolName ?? '(none)'}`)
  return allow()
}
