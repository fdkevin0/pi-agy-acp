import { randomBytes, timingSafeEqual } from 'node:crypto'
import { once } from 'node:events'
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http'
import type { AddressInfo } from 'node:net'
import type { AcpPermissionOutcome, AcpPermissionRequest, AcpSessionUpdate } from './acp-process.ts'
import { digest, isRecord, VERSION, type BridgeTool, type ContentBlock, type ToolSchema } from './util.ts'

export type { BridgeTool }
export const MCP_SERVER_NAME = 'pi'
export const AGENT_TOOL_PREFIX = `mcp_${MCP_SERVER_NAME}_`
export const CALL_TOOL_NAME = 'pi_call_tool'
export const AWAIT_TOOL_NAME = 'pi_await_result'
/** Byte ceiling keeping advertised MCP schemas below agy's ~1,500B lazy cutoff. */
export const MAX_EAGER_BRIDGE_TOOL_BYTES = 1_350

export const AWAIT_TOOL: BridgeTool = {
  name: AWAIT_TOOL_NAME,
  description:
    'Wait for the result of a harness tool call that reported it is still running. ' +
    'Call this only when a tool result tells you to, passing the call_id it gave.',
  inputSchema: {
    type: 'object',
    properties: { call_id: { type: 'string', description: 'The call id from the still-running notice.' } },
    required: ['call_id'],
  },
}
export const CALL_TOOL: BridgeTool = {
  name: CALL_TOOL_NAME,
  description: 'Invoke any harness tool by exact name when mcp_pi_<name> is absent from your direct tool declarations.',
  inputSchema: {
    type: 'object',
    properties: {
      name: { type: 'string', description: 'Exact Pi tool name without mcp_pi_ prefix.' },
      arguments: { type: 'object', description: 'Arguments object matching that tool schema.' },
    },
    required: ['name'],
  },
}

export type BridgeContent = Extract<ContentBlock, { type: 'text' | 'image' }>
export interface BridgeToolResult { content: BridgeContent[]; isError?: boolean }
export interface BridgeCallRequest {
  tenantKey: string | undefined; acpSessionId: string | undefined; name: string
  arguments: Record<string, unknown>; signal: AbortSignal
  /** Synchronously finalize and write the tool result onto the open SSE stream. */
  commit?: (finalize: () => BridgeToolResult) => BridgeToolResult
}
export interface BridgeRouter {
  listTools(tenantKey: string | undefined): BridgeTool[]
  callTool(request: BridgeCallRequest): Promise<BridgeToolResult>
  authorize(tenantKey: string | undefined, bearerToken: string | undefined): boolean
}
export interface McpBridgeOptions { keepAliveMs: number; log?: (message: string) => void }

const MAX_BODY_BYTES = 8 * 1024 * 1024
const MCP_PROTOCOL_VERSION = '2025-06-18'
const CONVERSATION_META_KEY = 'antigravity.google/conversation_id'
const STATIC_REPLIES: Record<string, unknown> = {
  ping: {},
  'resources/list': { resources: [] },
  'resources/templates/list': { resourceTemplates: [] },
  'prompts/list': { prompts: [] },
}

type RpcRequest = { id: string | number; method: string; params?: unknown }
type TenantEntry = {
  secret: Buffer; tools: readonly BridgeTool[]; onCall: (req: BridgeCallRequest) => Promise<BridgeToolResult>
}

export class McpBridge {
  private server: Server | undefined
  private port = 0
  private closing: Promise<void> | undefined
  private readonly openResponses = new Set<ServerResponse>()
  private readonly handshakes = new Set<string>()
  private readonly tenants = new Map<string, TenantEntry>()
  private readonly router: BridgeRouter
  private readonly options: McpBridgeOptions

  constructor(routerOrOptions: BridgeRouter | McpBridgeOptions, options?: McpBridgeOptions) {
    this.options = options ?? (routerOrOptions as McpBridgeOptions)
    this.router = options ? (routerOrOptions as BridgeRouter) : {
      listTools: (key) => {
        const e = key ? this.tenants.get(key) : undefined
        return e ? [...e.tools, AWAIT_TOOL, CALL_TOOL] : []
      },
      callTool: (req) => {
        const e = req.tenantKey ? this.tenants.get(req.tenantKey) : undefined
        return e ? e.onCall(req) : Promise.resolve({
          content: [{ type: 'text', text: 'No harness turn is waiting for this tool call.' }], isError: true,
        })
      },
      authorize: (key, token) => {
        const e = key ? this.tenants.get(key) : undefined
        if (!e || !token) return false
        const given = Buffer.from(token, 'utf8')
        return given.length === e.secret.length && timingSafeEqual(given, e.secret)
      },
    }
  }

  get url(): string { return `http://127.0.0.1:${this.port}/mcp` }

  registerTenant(
    tenantKey: string, tools: readonly BridgeTool[], onCall: (req: BridgeCallRequest) => Promise<BridgeToolResult>,
  ): string {
    const secret = randomBytes(24).toString('hex')
    this.tenants.set(tenantKey, { secret: Buffer.from(secret, 'utf8'), tools, onCall })
    return secret
  }

  hasHandshake(tenantKey: string | undefined): boolean {
    return tenantKey !== undefined && this.handshakes.has(tenantKey)
  }

  forgetTenant(tenantKey: string | undefined): void {
    if (tenantKey !== undefined) { this.tenants.delete(tenantKey); this.handshakes.delete(tenantKey) }
  }

  async start(): Promise<void> {
    if (this.server) return
    const opts = { headersTimeout: 10_000, requestTimeout: 30_000, connectionsCheckingInterval: 1_000 }
    const server = createServer(opts, (req, res) => {
      const onErr = (side: string) => (e: Error) => {
        this.log(`mcp: ${side} stream error: ${e.message}`)
        res.destroy()
      }
      req.on('error', onErr('request'))
      res.on('error', onErr('response'))
      void this.handle(req, res).catch((e: unknown) => {
        this.log(`mcp: request failed: ${e instanceof Error ? e.message : 'unknown error'}`)
        if (res.headersSent || res.destroyed) return void res.destroy()
        closeStatus(res, 500)
      })
    })
    await once(server.listen(0, '127.0.0.1'), 'listening')
    server.on('error', (e) => this.log(`mcp: server error: ${e.message}`))
    this.port = (server.address() as AddressInfo).port
    this.server = server
  }

  async close(): Promise<void> {
    const server = this.server
    this.server = undefined
    for (const res of this.openResponses) res.destroy()
    this.openResponses.clear()
    this.handshakes.clear()
    this.tenants.clear()
    if (server) {
      const prev = this.closing
      const next = new Promise<void>((r) => { server.close(() => r()); server.closeAllConnections() })
      const chained = prev ? Promise.all([prev, next]).then(() => {}) : next
      this.closing = chained
      void chained.finally(() => { if (this.closing === chained) this.closing = undefined })
    }
    await this.closing
  }

  private log(message: string): void { try { this.options.log?.(message) } catch { /* Ignore sink failures. */ } }

  private async handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    let url: URL
    try { url = new URL(req.url ?? '/', 'http://127.0.0.1') } catch { return closeStatus(res, 400) }
    const segments = url.pathname.split('/').filter(Boolean)
    if (segments[0] !== 'mcp' || segments.length > 2) return void res.writeHead(404).end()
    const tenantKey = segments[1]
    const auth = req.headers.authorization
    if (!tenantKey || !this.router.authorize(tenantKey, auth?.startsWith('Bearer ') ? auth.slice(7) : undefined))
      return void res.writeHead(401).end()
    if (req.method === 'DELETE') return void res.writeHead(200).end()
    if (req.method !== 'POST') return void res.writeHead(405, { allow: 'POST, DELETE' }).end()

    const text = await readBody(req)
    if (text === null) return closeStatus(res, 413)
    let body: unknown
    try { body = JSON.parse(text) }
    catch { return writeJson(res, 400, { jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Parse error' } }) }

    const messages = Array.isArray(body) ? body : [body]
    const requests = messages.filter(
      (m): m is RpcRequest => isRecord(m) && typeof m.method === 'string' && m.id != null,
    )
    if (requests.length === 0) return void res.writeHead(202).end()
    if (requests.length === 1 && requests[0]!.method === 'tools/call')
      return this.handleCall(res, requests[0]!, tenantKey)
    const replies = requests.map((r) => this.answer(r, tenantKey))
    writeJson(res, 200, Array.isArray(body) ? replies : replies[0])
  }

  private answer(req: RpcRequest, tenantKey: string): unknown {
    const ok = (result: unknown) => ({ jsonrpc: '2.0', id: req.id, result })
    const err = (code: number, message: string) => ({ jsonrpc: '2.0', id: req.id, error: { code, message } })
    if (Object.hasOwn(STATIC_REPLIES, req.method)) return ok(STATIC_REPLIES[req.method])
    if (req.method === 'tools/list') return ok({ tools: this.router.listTools(tenantKey) })
    if (req.method === 'tools/call') return err(-32600, 'tools/call must be sent alone')
    if (req.method !== 'initialize') return err(-32601, `Method not found: ${req.method}`)
    const params = isRecord(req.params) ? req.params : {}
    this.handshakes.add(tenantKey)
    return ok({
      protocolVersion: typeof params.protocolVersion === 'string' ? params.protocolVersion : MCP_PROTOCOL_VERSION,
      capabilities: { tools: { listChanged: false } },
      serverInfo: { name: MCP_SERVER_NAME, version: VERSION },
      instructions: 'Tools of the Pi session. Every call is executed by the harness under its own permission policy.',
    })
  }

  private async handleCall(res: ServerResponse, req: RpcRequest, tenantKey: string): Promise<void> {
    if (res.destroyed || res.closed) return
    const params = isRecord(req.params) ? req.params : {}
    const meta = isRecord(params._meta) ? params._meta : {}
    const name = typeof params.name === 'string' ? params.name : ''
    const progressToken = meta.progressToken

    // Answer immediately as SSE so agy's 60s HTTP header deadline never trips while Pi runs tools.
    res.writeHead(200, {
      'content-type': 'text/event-stream', 'cache-control': 'no-cache, no-transform', connection: 'keep-alive',
    })
    res.flushHeaders()
    this.openResponses.add(res)
    const ac = new AbortController()
    let settled = false, wrote = false, ticks = 0
    const finishWrite = (result: BridgeToolResult) => {
      if (wrote || res.writableEnded || res.destroyed) return
      settled = wrote = true
      writeEvent(res, { jsonrpc: '2.0', id: req.id, result })
      res.end()
    }
    const keepAlive = setInterval(() => {
      if (res.writableEnded || res.destroyed) return
      try {
        res.write(': keepalive\n\n')
        if (typeof progressToken === 'string' || typeof progressToken === 'number') {
          writeEvent(res, {
            jsonrpc: '2.0', method: 'notifications/progress',
            params: { progressToken, progress: ++ticks, message: 'Pi is running the tool' },
          })
        }
      } catch (e) {
        clearInterval(keepAlive)
        this.log(`mcp: keepalive write failed: ${e instanceof Error ? e.message : 'unknown error'}`)
      }
    }, this.options.keepAliveMs)
    keepAlive.unref()

    const onClose = () => {
      this.openResponses.delete(res)
      clearInterval(keepAlive)
      if (!settled) ac.abort(new Error('MCP client closed the tool call'))
    }
    res.on('close', onClose)
    const commit = (finalize: () => BridgeToolResult): BridgeToolResult => {
      if (res.writableEnded || res.destroyed || ac.signal.aborted)
        return { content: [{ type: 'text', text: 'The tool call was cancelled.' }], isError: true }
      const out = finalize()
      finishWrite(out)
      return out
    }

    try {
      const result = await Promise.resolve().then(() => this.router.callTool({
        tenantKey,
        acpSessionId: typeof meta[CONVERSATION_META_KEY] === 'string' ? meta[CONVERSATION_META_KEY] : undefined,
        name, arguments: isRecord(params.arguments) ? params.arguments : {}, signal: ac.signal, commit,
      })).catch((e: unknown): BridgeToolResult => ({
        content: [{ type: 'text', text: e instanceof Error ? e.message : String(e) }], isError: true,
      }))
      settled = true
      clearInterval(keepAlive)
      finishWrite(result)
    } finally {
      clearInterval(keepAlive)
      this.openResponses.delete(res)
      res.off('close', onClose)
    }
    if (ac.signal.aborted) this.log(`mcp: call ${name} finished after the agent disconnected`)
  }
}

async function readBody(req: IncomingMessage): Promise<string | null> {
  if (Number(req.headers['content-length']) > MAX_BODY_BYTES) return null
  const chunks: Buffer[] = []
  let bytes = 0
  // Preserve socket on early exit so the 413 response can still be flushed.
  for await (const chunk of req.iterator({ destroyOnReturn: false })) {
    bytes += (chunk as Buffer).length
    if (bytes > MAX_BODY_BYTES) return null
    chunks.push(chunk as Buffer)
  }
  return Buffer.concat(chunks).toString('utf8')
}

const closeStatus = (res: ServerResponse, status: number): void =>
  void res.writeHead(status, { connection: 'close' }).end(() => res.destroy())
const writeJson = (res: ServerResponse, status: number, value: unknown): void => {
  const body = JSON.stringify(value)
  res.writeHead(status, { 'content-type': 'application/json', 'content-length': Buffer.byteLength(body) }).end(body)
}
const writeEvent = (res: ServerResponse, value: unknown): void =>
  void res.write(`event: message\ndata: ${JSON.stringify(value)}\n\n`)

export function consumeToolDelta(
  conv: { readonly advertisedToolDigests: ReadonlyMap<string, string>; readonly knownTools: Map<string, string> },
  tools: readonly BridgeTool[],
): string {
  const lines: string[] = []
  const active = new Set<string>()
  for (const tool of tools) {
    active.add(tool.name)
    const hash = digest(tool)
    if (conv.knownTools.get(tool.name) === hash) continue
    conv.knownTools.set(tool.name, hash)
    const advertisedHash = conv.advertisedToolDigests.get(tool.name)
    if (advertisedHash === hash) { lines.push(`[tool restored: ${AGENT_TOOL_PREFIX}${tool.name}]`); continue }
    const spec = JSON.stringify({ name: tool.name, description: tool.description, parameters: tool.inputSchema })
    const invokeVia = `${AGENT_TOOL_PREFIX}${CALL_TOOL_NAME} with {"name":"${tool.name}","arguments":{...}}`
    lines.push(advertisedHash !== undefined
      ? `[tool updated — direct ${AGENT_TOOL_PREFIX}${tool.name} is stale; invoke via ${invokeVia}]: ${spec}`
      : `[tool available via ${invokeVia}]: ${spec}`)
  }
  for (const name of [...conv.knownTools.keys()])
    if (!active.has(name)) { conv.knownTools.delete(name); lines.push(`[tool disabled: ${name}]`) }
  return lines.length > 0 ? `<harness_tool_update>\n${lines.join('\n')}\n</harness_tool_update>` : ''
}

function shortenText(text: string, maxChars: number): string {
  const clean = text.replace(/\s+/gu, ' ').trim()
  if (clean.length <= maxChars) return clean
  const end = clean.indexOf('. ')
  return end >= 32 && end + 1 <= maxChars
    ? clean.slice(0, end + 1)
    : `${clean.slice(0, Math.max(1, maxChars - 1)).trimEnd()}…`
}

export function compactBridgeTool(tool: BridgeTool): BridgeTool {
  if (Buffer.byteLength(JSON.stringify(tool), 'utf8') <= MAX_EAGER_BRIDGE_TOOL_BYTES) return tool
  let current = tool
  for (const [descMax, propMax] of [[220, 90], [140, 0]] as const) {
    const inputSchema = JSON.parse(JSON.stringify(tool.inputSchema, (k, v: unknown) =>
      k === 'description' && typeof v === 'string' ? (propMax > 0 ? shortenText(v, propMax) : undefined) : v,
    )) as Record<string, unknown>
    current = { name: tool.name, description: shortenText(tool.description, descMax), inputSchema }
    if (Buffer.byteLength(JSON.stringify(current), 'utf8') <= MAX_EAGER_BRIDGE_TOOL_BYTES) return current
  }
  return current
}

export const toBridgeTools = (tools: readonly ToolSchema[] | undefined): BridgeTool[] =>
  (tools ?? []).map((t) => ({
    name: t.name, description: t.description,
    inputSchema: t.parameters.type === undefined ? { type: 'object', ...t.parameters } : t.parameters,
  }))

// --- Fail-closed MCP permission gate ---

export interface ReportedToolCall { kind?: string; serverName?: string; toolName?: string; conflict?: boolean }
export interface PermissionContext {
  sessionId: string | undefined; turnActive: boolean; hasHandshake: boolean
  reportedToolCalls: ReadonlyMap<string, ReportedToolCall> | undefined
  advertisedTools: ReadonlySet<string> | ReadonlyMap<string, unknown> | undefined
}
export interface PermissionDecision { outcome: AcpPermissionOutcome; refusalReason?: string }

function reconcile(values: readonly unknown[]): { value?: string; conflict: boolean } {
  const unique = [...new Set(values.filter((v): v is string => typeof v === 'string' && v.length > 0))]
  return { ...(unique[0] !== undefined ? { value: unique[0] } : {}), conflict: unique.length > 1 }
}

/**
 * Extract structured `(serverName, toolName)` from `session/update` or `session/request_permission`,
 * ignoring untrusted `title`/`rawInput`.
 */
export function structuredToolMeta(
  toolCall: AcpPermissionRequest['toolCall'],
): { serverName?: string; toolName?: string; conflict?: boolean } {
  const meta = toolCall?._meta
  const server = reconcile([toolCall?.mcpServerName, meta?.mcpServerName, meta?.serverName, meta?.server])
  const tool = reconcile([toolCall?.mcpToolName, meta?.mcpToolName, meta?.toolName, meta?.tool])
  const flat = typeof toolCall?.name === 'string' && toolCall.name.length > 0 ? toolCall.name : undefined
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
  const conflict = server.conflict || tool.conflict ||
    (hasExplicit && (!hasPrefix || (tool.value !== undefined && tool.value !== flatTool)))
  return {
    serverName: server.value ?? (hasPrefix ? candidateServer : `non-pi:${flat}`),
    toolName: tool.value ?? flatTool,
    ...(conflict ? { conflict: true } : {}),
  }
}

export function recordReportedToolCall(
  conv: { reportedToolCalls: Map<string, ReportedToolCall> }, update: AcpSessionUpdate,
): 'created' | 'merged' | 'conflict' | undefined {
  if ((update.sessionUpdate !== 'tool_call' && update.sessionUpdate !== 'tool_call_update') ||
      typeof update.toolCallId !== 'string' || update.toolCallId.length === 0) return
  const meta = structuredToolMeta(update)
  const existing = conv.reportedToolCalls.get(update.toolCallId)
  const merged: ReportedToolCall = existing ? { ...existing } : {}
  let conflict = meta.conflict === true
  const nextVals = {
    kind: typeof update.kind === 'string' ? update.kind : undefined,
    serverName: meta.serverName,
    toolName: meta.toolName,
  }
  for (const key of ['kind', 'serverName', 'toolName'] as const) {
    const next = nextVals[key]
    if (next === undefined) continue
    if (merged[key] !== undefined && merged[key] !== next) conflict = true
    else merged[key] = next
  }
  if (conflict) merged.conflict = true
  conv.reportedToolCalls.set(update.toolCallId, merged)
  return conflict ? 'conflict' : existing ? 'merged' : 'created'
}

export const isEmptyInput = (v: unknown): boolean =>
  v == null || (
    typeof v === 'string' ? v.trim().length === 0
      : Array.isArray(v) ? v.length === 0
      : isRecord(v) && Object.keys(v).length === 0
  )

/** Fail-closed permission gate: grants `allow_once` only for verified `pi` MCP calls. */
export function decidePermission(request: AcpPermissionRequest, ctx: PermissionContext): PermissionDecision {
  const pick = (kind: string): AcpPermissionOutcome => {
    const opt = Array.isArray(request.options)
      ? request.options.find((o) => isRecord(o) && o.kind === kind && typeof o.optionId === 'string') : undefined
    return opt ? { outcome: 'selected', optionId: opt.optionId } : { outcome: 'cancelled' }
  }
  const reject = (refusalReason: string): PermissionDecision => ({ outcome: pick('reject_once'), refusalReason })
  const allow = (): PermissionDecision => ({ outcome: pick('allow_once') })

  if (!ctx.sessionId || request.sessionId !== ctx.sessionId) return reject('session mismatch')
  if (!ctx.turnActive) return reject('no live turn')
  const toolCallId = request.toolCall?.toolCallId
  if (typeof toolCallId !== 'string' || toolCallId.length === 0) return reject('missing toolCallId')

  const reported = ctx.reportedToolCalls?.get(toolCallId)
  const claimed = structuredToolMeta(request.toolCall)
  if (claimed.conflict) return reject('conflicting tool metadata in permission request')
  if (!reported) {
    if (claimed.serverName !== undefined || claimed.toolName !== undefined)
      return reject(`tool call ${toolCallId} was never reported by the agent`)
    if (request.toolCall?.kind === 'other' && isEmptyInput(request.toolCall.rawInput))
      return ctx.hasHandshake ? allow() : reject('identity-less probe without a completed MCP handshake')
    return reject('missing structured tool metadata')
  }
  if (reported.conflict) return reject(`reported identity of tool call ${toolCallId} conflicts across agent updates`)
  if (claimed.serverName !== undefined && claimed.serverName !== reported.serverName)
    return reject('MCP server name conflict')
  if (claimed.toolName !== undefined && claimed.toolName !== reported.toolName) return reject('tool name conflict')
  if (reported.serverName !== MCP_SERVER_NAME) return reject(`unknown MCP server ${reported.serverName ?? '(none)'}`)
  const allowed = reported.toolName !== undefined && (
    ctx.advertisedTools?.has(reported.toolName) === true ||
    reported.toolName === AWAIT_TOOL_NAME ||
    reported.toolName === CALL_TOOL_NAME
  )
  return allowed ? allow() : reject(`tool is not offered to this session: ${reported.toolName ?? '(none)'}`)
}
