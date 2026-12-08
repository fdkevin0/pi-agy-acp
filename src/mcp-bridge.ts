import {
  createServer,
  type IncomingMessage,
  type Server,
  type ServerResponse,
} from 'node:http'
import type { AddressInfo } from 'node:net'
import { VERSION } from './config.ts'
import type { ToolSchema } from './protocol.ts'
import { digest, isRecord } from './util.ts'

export const MCP_SERVER_NAME = 'pi'
export const AGENT_TOOL_PREFIX = `mcp_${MCP_SERVER_NAME}_`
export const CALL_TOOL_NAME = 'pi_call_tool'
export const AWAIT_TOOL_NAME = 'pi_await_result'
/** Byte ceiling keeping advertised MCP schemas below agy's ~1,500B lazy cutoff. */
export const MAX_EAGER_BRIDGE_TOOL_BYTES = 1_350

export interface BridgeTool {
  name: string
  description: string
  inputSchema: Record<string, unknown>
}

export const AWAIT_TOOL: BridgeTool = {
  name: AWAIT_TOOL_NAME,
  description:
    'Wait for the result of a harness tool call that reported it is still running. Call this only when a tool result tells you to, passing the call_id it gave.',
  inputSchema: {
    type: 'object',
    properties: {
      call_id: { type: 'string', description: 'The call id from the still-running notice.' },
    },
    required: ['call_id'],
  },
}

export const CALL_TOOL: BridgeTool = {
  name: CALL_TOOL_NAME,
  description:
    'Invoke any harness tool by exact name when mcp_pi_<name> is absent from your direct tool declarations.',
  inputSchema: {
    type: 'object',
    properties: {
      name: { type: 'string', description: 'Exact Pi tool name without mcp_pi_ prefix.' },
      arguments: { type: 'object', description: 'Arguments object matching that tool schema.' },
    },
    required: ['name'],
  },
}

export type BridgeContent =
  | { type: 'text'; text: string }
  | { type: 'image'; data: string; mimeType: string }

export interface BridgeToolResult {
  content: BridgeContent[]
  isError?: boolean
}

export interface BridgeCallRequest {
  tenantKey: string | undefined
  acpSessionId: string | undefined
  name: string
  arguments: Record<string, unknown>
  signal: AbortSignal
  /** Synchronously finalize and write the tool result onto the open SSE stream. */
  commit?: (finalize: () => BridgeToolResult) => BridgeToolResult
}

export interface BridgeRouter {
  listTools(tenantKey: string | undefined): BridgeTool[]
  callTool(request: BridgeCallRequest): Promise<BridgeToolResult>
  authorize(tenantKey: string | undefined, bearerToken: string | undefined): boolean
}

export interface McpBridgeOptions {
  keepAliveMs: number
  log?: (message: string) => void
}

const MAX_BODY_BYTES = 8 * 1024 * 1024
const MCP_PROTOCOL_VERSION = '2025-06-18'
const CONVERSATION_META_KEY = 'antigravity.google/conversation_id'

interface RpcRequest {
  id: string | number
  method: string
  params?: unknown
}

class HttpError extends Error {
  readonly status: number
  constructor(status: number) {
    super(`HTTP ${status}`)
    this.status = status
  }
}

export class McpBridge {
  private server: Server | undefined
  private port = 0
  private readonly openResponses = new Set<ServerResponse>()
  private readonly pendingCloses = new Set<Promise<void>>()
  private readonly handshakes = new Set<string>()
  private readonly router: BridgeRouter
  private readonly options: McpBridgeOptions

  constructor(router: BridgeRouter, options: McpBridgeOptions) {
    this.router = router
    this.options = options
  }

  get url(): string {
    return `http://127.0.0.1:${this.port}/mcp`
  }

  async start(): Promise<void> {
    if (this.server !== undefined) return
    const server = createServer(
      { headersTimeout: 10_000, requestTimeout: 30_000, connectionsCheckingInterval: 1_000 },
      (req, res) => {
        req.on('error', (error) => {
          this.log(`mcp: request stream error: ${error.message}`)
          res.destroy()
        })
        res.on('error', (error) => {
          this.log(`mcp: response stream error: ${error.message}`)
          res.destroy()
        })
        void this.handle(req, res).catch((error: unknown) => {
          this.log(`mcp: request failed: ${error instanceof Error ? error.message : 'unknown error'}`)
          if (res.headersSent || res.destroyed) return void res.destroy()
          res.writeHead(error instanceof HttpError ? error.status : 500, { connection: 'close' })
          res.end(() => res.destroy())
        })
      },
    )
    server.on('error', (error) => this.log(`mcp: server error: ${error.message}`))
    await new Promise<void>((resolve, reject) => {
      server.once('error', reject)
      server.listen(0, '127.0.0.1', () => {
        server.off('error', reject)
        resolve()
      })
    })
    this.port = (server.address() as AddressInfo).port
    this.server = server
  }

  async close(): Promise<void> {
    const server = this.server
    this.server = undefined
    for (const res of this.openResponses) res.destroy()
    this.openResponses.clear()
    this.handshakes.clear()
    if (server !== undefined) {
      const closing = new Promise<void>((resolve) => {
        server.close(() => resolve())
        server.closeAllConnections()
      }).finally(() => this.pendingCloses.delete(closing))
      this.pendingCloses.add(closing)
    }
    if (this.pendingCloses.size > 0) await Promise.all([...this.pendingCloses])
  }

  hasHandshake(tenantKey: string | undefined): boolean {
    return tenantKey !== undefined && this.handshakes.has(tenantKey)
  }

  forgetTenant(tenantKey: string | undefined): void {
    if (tenantKey !== undefined) this.handshakes.delete(tenantKey)
  }

  private log(message: string): void {
    try {
      this.options.log?.(message)
    } catch {
      // Diagnostic sinks must not escape the HTTP boundary.
    }
  }

  private async handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    let url: URL
    try {
      url = new URL(req.url ?? '/', 'http://127.0.0.1')
    } catch {
      throw new HttpError(400)
    }
    const segments = url.pathname.split('/').filter(Boolean)
    if (segments[0] !== 'mcp' || segments.length > 2) return void res.writeHead(404).end()
    const tenantKey = segments.length === 2 ? segments[1] : undefined
    const auth = req.headers.authorization
    const bearer = auth?.startsWith('Bearer ') ? auth.slice(7) : undefined
    if (!tenantKey || !this.router.authorize(tenantKey, bearer))
      return void res.writeHead(401).end()
    if (req.method === 'DELETE') return void res.writeHead(200).end()
    if (req.method !== 'POST')
      return void res.writeHead(405, { allow: 'POST, DELETE' }).end()

    const text = await readBody(req)
    let body: unknown
    try {
      body = JSON.parse(text)
    } catch {
      return writeJson(res, 400, {
        jsonrpc: '2.0',
        id: null,
        error: { code: -32700, message: 'Parse error' },
      })
    }
    const messages = Array.isArray(body) ? body : [body]
    const requests = messages.filter(
      (m): m is RpcRequest =>
        isRecord(m) && typeof m.method === 'string' && m.id !== undefined && m.id !== null,
    )
    if (requests.length === 0) return void res.writeHead(202).end()
    if (requests.length === 1 && requests[0]!.method === 'tools/call')
      return this.handleCall(res, requests[0]!, tenantKey)
    const replies = requests.map((r) => this.answer(r, tenantKey))
    writeJson(res, 200, Array.isArray(body) ? replies : replies[0])
  }

  private answer(request: RpcRequest, tenantKey: string): unknown {
    const ok = (result: unknown) => ({ jsonrpc: '2.0', id: request.id, result })
    const err = (code: number, message: string) => ({
      jsonrpc: '2.0',
      id: request.id,
      error: { code, message },
    })
    switch (request.method) {
      case 'initialize': {
        const params = isRecord(request.params) ? request.params : {}
        const protocolVersion =
          typeof params.protocolVersion === 'string'
            ? params.protocolVersion
            : MCP_PROTOCOL_VERSION
        this.handshakes.add(tenantKey)
        return ok({
          protocolVersion,
          capabilities: { tools: { listChanged: false } },
          serverInfo: { name: 'pi', version: VERSION },
          instructions:
            'Tools of the Pi session. Every call is executed by the harness under its own permission policy.',
        })
      }
      case 'ping':
        return ok({})
      case 'tools/list':
        return ok({ tools: this.router.listTools(tenantKey) })
      case 'resources/list':
        return ok({ resources: [] })
      case 'resources/templates/list':
        return ok({ resourceTemplates: [] })
      case 'prompts/list':
        return ok({ prompts: [] })
      case 'tools/call':
        return err(-32600, 'tools/call must be sent alone')
      default:
        return err(-32601, `Method not found: ${request.method}`)
    }
  }

  private async handleCall(
    res: ServerResponse,
    request: RpcRequest,
    tenantKey: string,
  ): Promise<void> {
    if (res.destroyed || res.closed) return
    const params = isRecord(request.params) ? request.params : {}
    const meta = isRecord(params._meta) ? params._meta : {}
    const name = typeof params.name === 'string' ? params.name : ''
    const args = isRecord(params.arguments) ? params.arguments : {}
    const progressToken = meta.progressToken
    const acpSessionId =
      typeof meta[CONVERSATION_META_KEY] === 'string'
        ? (meta[CONVERSATION_META_KEY] as string)
        : undefined

    // Answer immediately as SSE so agy's 60s HTTP header deadline never trips while Pi runs tools.
    res.writeHead(200, {
      'content-type': 'text/event-stream',
      'cache-control': 'no-cache, no-transform',
      connection: 'keep-alive',
    })
    res.flushHeaders()
    this.openResponses.add(res)
    const controller = new AbortController()
    let settled = false
    let wroteResponse = false
    let ticks = 0
    const keepAlive = setInterval(() => {
      if (res.writableEnded || res.destroyed) return
      ticks++
      try {
        res.write(': keepalive\n\n')
        if (typeof progressToken === 'string' || typeof progressToken === 'number') {
          writeEvent(res, {
            jsonrpc: '2.0',
            method: 'notifications/progress',
            params: { progressToken, progress: ticks, message: 'Pi is running the tool' },
          })
        }
      } catch (error) {
        clearInterval(keepAlive)
        this.log(
          `mcp: keepalive write failed: ${error instanceof Error ? error.message : 'unknown error'}`,
        )
      }
    }, this.options.keepAliveMs)
    keepAlive.unref()

    const onClose = () => {
      this.openResponses.delete(res)
      clearInterval(keepAlive)
      if (!settled) controller.abort(new Error('MCP client closed the tool call'))
    }
    res.on('close', onClose)

    const commit = (finalize: () => BridgeToolResult): BridgeToolResult => {
      if (res.writableEnded || res.destroyed || controller.signal.aborted) {
        return { content: [{ type: 'text', text: 'The tool call was cancelled.' }], isError: true }
      }
      const finalResult = finalize()
      writeEvent(res, { jsonrpc: '2.0', id: request.id, result: finalResult })
      settled = true
      wroteResponse = true
      res.end()
      return finalResult
    }

    try {
      let result: BridgeToolResult
      try {
        result = await this.router.callTool({
          tenantKey,
          acpSessionId,
          name,
          arguments: args,
          signal: controller.signal,
          commit,
        })
      } catch (error) {
        result = {
          content: [{ type: 'text', text: error instanceof Error ? error.message : String(error) }],
          isError: true,
        }
      } finally {
        settled = true
        clearInterval(keepAlive)
      }
      if (!wroteResponse && !res.writableEnded && !res.destroyed) {
        writeEvent(res, { jsonrpc: '2.0', id: request.id, result })
        res.end()
      }
    } finally {
      this.openResponses.delete(res)
      res.off('close', onClose)
    }
    if (controller.signal.aborted)
      this.log(`mcp: call ${name} finished after the agent disconnected`)
  }
}

async function readBody(req: IncomingMessage): Promise<string> {
  if (Number(req.headers['content-length']) > MAX_BODY_BYTES) throw new HttpError(413)
  const chunks: Buffer[] = []
  let bytes = 0
  // Preserve socket on early exit so the 413 response can still be flushed.
  for await (const chunk of req.iterator({ destroyOnReturn: false })) {
    bytes += chunk.length
    if (bytes > MAX_BODY_BYTES) throw new HttpError(413)
    chunks.push(chunk as Buffer)
  }
  return Buffer.concat(chunks).toString('utf8')
}

function writeJson(res: ServerResponse, status: number, value: unknown): void {
  const body = JSON.stringify(value)
  res.writeHead(status, {
    'content-type': 'application/json',
    'content-length': Buffer.byteLength(body),
  })
  res.end(body)
}

function writeEvent(res: ServerResponse, value: unknown): void {
  res.write(`event: message\ndata: ${JSON.stringify(value)}\n\n`)
}

export function consumeToolDelta(
  conv: {
    readonly advertisedToolDigests: ReadonlyMap<string, string>
    readonly knownTools: Map<string, string>
  },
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
    if (advertisedHash === hash) {
      lines.push(`[tool restored: ${AGENT_TOOL_PREFIX}${tool.name}]`)
    } else {
      const spec = JSON.stringify({
        name: tool.name,
        description: tool.description,
        parameters: tool.inputSchema,
      })
      lines.push(
        advertisedHash !== undefined
          ? `[tool updated — direct ${AGENT_TOOL_PREFIX}${tool.name} is stale; invoke via ${AGENT_TOOL_PREFIX}${CALL_TOOL_NAME} with {"name":"${tool.name}","arguments":{...}}]: ${spec}`
          : `[tool available via ${AGENT_TOOL_PREFIX}${CALL_TOOL_NAME} with {"name":"${tool.name}","arguments":{...}}]: ${spec}`,
      )
    }
  }
  for (const name of [...conv.knownTools.keys()]) {
    if (!active.has(name)) {
      conv.knownTools.delete(name)
      lines.push(`[tool disabled: ${name}]`)
    }
  }
  return lines.length > 0
    ? `<harness_tool_update>\n${lines.join('\n')}\n</harness_tool_update>`
    : ''
}

function shortenText(text: string, maxChars: number): string {
  const clean = text.replace(/\s+/gu, ' ').trim()
  if (clean.length <= maxChars) return clean
  const sentenceEnd = clean.indexOf('. ')
  if (sentenceEnd >= 32 && sentenceEnd + 1 <= maxChars)
    return clean.slice(0, sentenceEnd + 1)
  return `${clean.slice(0, Math.max(1, maxChars - 1)).trimEnd()}…`
}

function compactSchemaNode(value: unknown, maxDescChars: number): unknown {
  if (Array.isArray(value))
    return value.map((item) => compactSchemaNode(item, maxDescChars))
  if (!isRecord(value)) return value
  const out: Record<string, unknown> = {}
  for (const [key, entry] of Object.entries(value)) {
    if (key === 'description' && typeof entry === 'string') {
      if (maxDescChars > 0) out[key] = shortenText(entry, maxDescChars)
      continue
    }
    out[key] = compactSchemaNode(entry, maxDescChars)
  }
  return out
}

export function compactBridgeTool(tool: BridgeTool): BridgeTool {
  if (Buffer.byteLength(JSON.stringify(tool), 'utf8') <= MAX_EAGER_BRIDGE_TOOL_BYTES)
    return tool
  let current = tool
  for (const [descMax, propMax] of [
    [220, 90],
    [140, 0],
  ] as const) {
    current = {
      name: tool.name,
      description: shortenText(tool.description, descMax),
      inputSchema: compactSchemaNode(tool.inputSchema, propMax) as Record<string, unknown>,
    }
    if (Buffer.byteLength(JSON.stringify(current), 'utf8') <= MAX_EAGER_BRIDGE_TOOL_BYTES)
      return current
  }
  return current
}

export function toBridgeTools(tools: readonly ToolSchema[] | undefined): BridgeTool[] {
  return (tools ?? []).map((t) => ({
    name: t.name,
    description: t.description,
    inputSchema:
      t.parameters.type === undefined ? { type: 'object', ...t.parameters } : t.parameters,
  }))
}
