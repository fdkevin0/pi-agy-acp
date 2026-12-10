#!/usr/bin/env node
// Scripted local stand-in for `agy acp` (ACP v1 over stdio + MCP HTTP client).
// Prompt directives:
//   CALL <tool> <json>              report tool call, ask permission, invoke MCP tool
//   NO_AWAIT_CALL <tool> <json>     same as CALL but do not follow relay notices
//   DENY_NATIVE <tool> <json>       unreported native call (tests E2E permission rejection)
//   PCALL <t1> <j1> ;; <t2> <j2>    parallel tool calls
//   WAIT_CANCEL                     block until session/cancel arrives
//   MAXTOK                          end first segment with max_tokens
//   USAGEUPD <n>                    emit session/update usage_update
//   USAGE <json>                    override session/prompt usage object
//   MAXCTX <n> / ESTCTX <n> / NOMAXCTX   control gen_metadata row
//   STEP <type> <payload>           insert a row into steps table
//   STOP <reason>                   override stopReason
//   NOTICE / OUTLIMIT               emit agy retry / output-cap notices
//   THOUGHT <text> / SAY <text>     emit thought / text chunks
//   PROMPT_ERR                      reject session/prompt
//   DROP_SESSION                    forget session server-side after replying (next RPC returns -32002)
import { appendFileSync, mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { createInterface } from 'node:readline'
import { DatabaseSync } from 'node:sqlite'
import { encodeGenMetadata, SAMPLE_MODELS } from './helpers.mjs'

const logFile = process.env.FAKE_AGY_LOG
const flatNames = process.env.FAKE_AGY_FLAT_NAMES === '1'
const lazyMcp = process.env.FAKE_AGY_LAZY_MCP === '1'
const homeIdx = process.argv.indexOf('--gemini-dir')
const home = homeIdx >= 0 ? process.argv[homeIdx + 1] : undefined
const sessions = new Map()
const inFlight = new Set()
let nextSession = 1
let rpcId = 100
let toolCallSeq = 0

const rl = createInterface({ input: process.stdin })
const send = (msg) => process.stdout.write(`${JSON.stringify(msg)}\n`)
const update = (sessionId, u) =>
  send({ jsonrpc: '2.0', method: 'session/update', params: { sessionId, update: u } })

const availableModels = () => [
  ...['gemini-4-neon', 'gemini-4-hydrogen'].flatMap((id) =>
    ['low', 'medium', 'high', 'xhigh'].map((l) => ({ modelId: `${id}-${l}`, name: `${id} (${l})` })),
  ),
  ...['gemini-4-carbon', 'gemini-4-argon', 'gemini-3.8-flash', 'claude-opus-5-5', 'claude-sonnet-5-5'].flatMap(
    (id) => ['low', 'medium', 'high'].map((l) => ({ modelId: `${id}-${l}`, name: `${id} (${l})` })),
  ),
  { modelId: 'gemini-pro-orchestrator-neon', name: 'Orchestrator (Neon)' },
  { modelId: 'gemini-pro-orchestrator', name: 'Orchestrator (Carbon)' },
  { modelId: 'gemini-pro-orchestrator-argon', name: 'Orchestrator (Argon)' },
  { modelId: 'gpt-oss-120b-medium', name: 'GPT-OSS 120B (Medium)' },
]

const configOptions = (s) => [
  { id: 'model', name: 'Model', category: 'model', type: 'select', currentValue: s.model, options: SAMPLE_MODELS },
  {
    id: 'thought_level',
    name: 'Thinking Level',
    category: 'thought_level',
    type: 'select',
    currentValue: s.level,
    options: [
      { value: 'low', name: 'Low' },
      { value: 'medium', name: 'Medium' },
      { value: 'high', name: 'High' },
      { value: 'xhigh', name: 'Extra High' },
    ],
  },
]

async function mcp(server, body) {
  const headers = { 'content-type': 'application/json', accept: 'application/json, text/event-stream' }
  for (const h of server.headers) headers[h.name.toLowerCase()] = h.value
  const res = await fetch(server.url, { method: 'POST', headers, body: JSON.stringify(body) })
  const text = await res.text()
  if ((res.headers.get('content-type') || '').includes('text/event-stream')) {
    const events = text
      .split('\n\n')
      .map((e) => e.split('\n').find((l) => l.startsWith('data: ')))
      .filter(Boolean)
      .map((l) => JSON.parse(l.slice(6)))
    return events.find((e) => e.id === body.id)
  }
  return text ? JSON.parse(text) : undefined
}

function askPermission(s, toolCall) {
  return new Promise((resolve) => {
    const id = ++rpcId
    const onClose = () => {
      rl.off('line', handler)
      resolve(undefined)
    }
    const handler = (line) => {
      try {
        const msg = JSON.parse(line)
        if (msg.id === id && msg.method === undefined) {
          rl.off('line', handler)
          rl.off('close', onClose)
          resolve(msg.result?.outcome)
        }
      } catch {
        // Ignore non-JSON lines.
      }
    }
    rl.on('line', handler)
    rl.once('close', onClose)
    send({
      jsonrpc: '2.0',
      id,
      method: 'session/request_permission',
      params: {
        sessionId: s.id,
        toolCall,
        options: [
          { optionId: 'allow-once', name: 'Allow once', kind: 'allow_once' },
          { optionId: 'allow-always', name: 'Always allow', kind: 'allow_always' },
          { optionId: 'reject-once', name: 'Reject', kind: 'reject_once' },
        ],
      },
    })
  })
}

async function runToolCall(s, name, args, opts = {}) {
  const toolCallId = `tc${++toolCallSeq}`
  const lazy = !opts.native && lazyMcp && s.mcp?._meta?.antigravity?.forceAllToolsEager !== true
  const toolCall = lazy ? {
    toolCallId, title: `MCP Tool ${name}`, kind: 'other', name: 'call_mcp_tool',
    rawInput: { ServerName: 'pi', ToolName: name, Arguments: args },
  } : {
    toolCallId,
    title: opts.native ? name : `mcp_pi_${name}`,
    kind: 'other',
    rawInput: opts.native ? { cmd: `mcp_pi_${name}` } : args,
    ...(opts.native ? {} : flatNames ? { name: `mcp_pi_${name}` } : { mcpServerName: 'pi', mcpToolName: name }),
  }
  if (!opts.native) update(s.id, { sessionUpdate: 'tool_call', ...toolCall })
  const outcome = await askPermission(s, toolCall)
  const selected = outcome?.outcome === 'selected' ? String(outcome.optionId) : 'cancelled'
  if (!selected.startsWith('allow')) {
    return `PERMISSION_${selected.startsWith('reject') ? 'REJECTED' : 'CANCELLED'}`
  }
  const res = await mcp(s.mcp, {
    jsonrpc: '2.0',
    id: ++rpcId,
    method: 'tools/call',
    params: {
      name,
      arguments: args,
      _meta: { progressToken: `p${rpcId}`, 'antigravity.google/conversation_id': s.id },
    },
  })
  let text = res.result.content.map((c) => c.text ?? `[${c.type}]`).join('')
  if (!opts.noAwaitRelay) {
    for (let hop = 0; hop < 20; hop++) {
      const m = /still running[\s\S]*pi_await_result with \{"call_id":"([^"]+)"\}/.exec(text)
      if (!m) break
      text = await runToolCall(s, 'pi_await_result', { call_id: m[1] })
    }
  }
  return text
}

function recordGenMetadata(s, text) {
  if (!s.db || text.includes('NOMAXCTX')) return
  const maxMatch = /\bMAXCTX\s+(\d+)/.exec(text)
  const estMatch = /\bESTCTX\s+(\d+)/.exec(text)
  const maxTokens = maxMatch
    ? Number(maxMatch[1])
    : s.model.startsWith('gpt-oss')
      ? 131_072
      : s.model.startsWith('gemini-4') || s.model.startsWith('gemini-pro-orchestrator')
        ? 512_000
        : 256_000
  const blob = encodeGenMetadata(maxTokens, estMatch ? Number(estMatch[1]) : undefined)
  s.db.prepare('INSERT INTO gen_metadata (idx, data, size) VALUES (?, ?, ?)').run(s.metaSeq++, blob, blob.length)
}

async function runPrompt(s, text) {
  recordGenMetadata(s, text)
  update(s.id, { sessionUpdate: 'agent_thought_chunk', content: { type: 'text', text: `thinking(${s.level})` } })
  if (text.includes('NOTICE')) {
    update(s.id, {
      sessionUpdate: 'agent_message_chunk',
      content: { type: 'text', text: '\n⚠ API error (attempt 1): EOF\n' },
    })
  }
  if (text.includes('OUTLIMIT')) {
    update(s.id, {
      sessionUpdate: 'agent_message_chunk',
      content: { type: 'text', text: 'Please keep your reasoning and response shorter.\nRetries remaining: 3\n' },
    })
  }
  const output = []
  let stopReason
  let customUsage
  let inHistory = false
  for (const line of text.split('\n')) {
    if (line === '<pi_history>') { inHistory = true; continue }
    if (line === '</pi_history>') { inHistory = false; continue }
    if (inHistory) continue
    if (line.startsWith('CALL ')) {
      const [, name, ...rest] = line.split(' ')
      output.push(`RESULT(${name})=${await runToolCall(s, name, JSON.parse(rest.join(' ')))}`)
    } else if (line.startsWith('NO_AWAIT_CALL ')) {
      const [, name, ...rest] = line.split(' ')
      output.push(`RESULT(${name})=${await runToolCall(s, name, JSON.parse(rest.join(' ')), { noAwaitRelay: true })}`)
    } else if (line.startsWith('DENY_NATIVE ')) {
      const [, name, ...rest] = line.split(' ')
      output.push(`RESULT(${name})=${await runToolCall(s, name, JSON.parse(rest.join(' ')), { native: true })}`)
    } else if (line.startsWith('PCALL ')) {
      const calls = line.slice(6).split(' ;; ').map((p) => {
        const [name, ...rest] = p.trim().split(' ')
        return [name, JSON.parse(rest.join(' '))]
      })
      const results = await Promise.all(calls.map(([n, a]) => runToolCall(s, n, a)))
      output.push(...results.map((r, i) => `RESULT(${calls[i][0]})=${r}`))
    } else if (line.startsWith('THOUGHT ')) {
      update(s.id, { sessionUpdate: 'agent_thought_chunk', content: { type: 'text', text: line.slice(8) } })
    } else if (line.startsWith('SAY ')) {
      update(s.id, { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: line.slice(4) } })
    } else if (line.startsWith('USAGEUPD ')) {
      update(s.id, { sessionUpdate: 'usage_update', used: Number(line.slice(9).trim()), size: 1_048_576 })
    } else if (line.startsWith('USAGE ')) {
      customUsage = JSON.parse(line.slice(6).trim())
    } else if (line.startsWith('STEP ')) {
      const rest = line.slice(5)
      const sep = rest.indexOf(' ')
      const stepType = Number(sep >= 0 ? rest.slice(0, sep) : rest)
      const payload = sep >= 0 ? rest.slice(sep + 1) : ''
      s.db?.prepare('INSERT INTO steps (idx, step_type, step_payload) VALUES (?, ?, ?)').run(
        s.stepSeq++,
        stepType,
        Buffer.from(payload, 'utf8'),
      )
    } else if (line.startsWith('STOP ')) {
      stopReason = line.slice(5).trim()
    } else if (!inHistory && line === 'WAIT_CANCEL' && !s.cancelled) {
      await new Promise((resolve) => { s.cancelWaiter = resolve })
    }
  }
  if (text.includes('PROMPT_ERR')) throw new Error('synthetic prompt error')
  if (s.cancelled) return { stopReason: 'cancelled' }
  if (stopReason !== undefined) return { stopReason }
  if (text.includes('MAXTOK') && !s.continued) {
    s.continued = true
    update(s.id, { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'part-one ' } })
    return { stopReason: 'max_tokens', usage: { inputTokens: 10, outputTokens: 5, totalTokens: 15 } }
  }
  const reply = output.length > 0 ? output.join(' | ') : `echo:${s.model}:${s.level}:${text.slice(-40)}`
  update(s.id, { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: reply } })
  return {
    stopReason: 'end_turn',
    usage: customUsage ?? {
      inputTokens: 600,
      outputTokens: 50,
      cachedReadTokens: 400,
      cachedWriteTokens: 0,
      thoughtTokens: 20,
      totalTokens: 1050,
    },
  }
}

function cancelSession(s) {
  s.cancelled = true
  const wake = s.cancelWaiter
  s.cancelWaiter = undefined
  wake?.()
}

async function handleLine(line) {
  const { id, method, params } = JSON.parse(line)
  if (method === undefined) return
  if (method === 'session/cancel') {
    const s = sessions.get(params?.sessionId)
    if (s) cancelSession(s)
    return
  }
  try {
    if (method === 'initialize') {
      return send({
        jsonrpc: '2.0',
        id,
        result: {
          protocolVersion: 1,
          agentCapabilities: {
            mcpCapabilities: { http: true },
            promptCapabilities: { image: process.env.FAKE_AGY_IMAGE !== '0', audio: false },
          },
          agentInfo: { name: 'fake-agy', version: process.env.FAKE_AGY_VERSION ?? '1.5.23' },
        },
      })
    }
    if (method === 'session/new') {
      const s = {
        id: `s${process.pid}-${nextSession++}`,
        model: 'gemini-4-argon',
        level: 'medium',
        mcp: params.mcpServers?.[0],
        system: params._meta?.antigravity?.systemPrompt?.append ?? '',
        tools: [],
        metaSeq: 0,
        stepSeq: 0,
        db: undefined,
      }
      sessions.set(s.id, s)
      if (home) {
        const convDir = join(home, 'agy', 'conversations')
        const brainDir = join(home, 'agy', 'brain', s.id)
        mkdirSync(convDir, { recursive: true })
        mkdirSync(brainDir, { recursive: true })
        s.db = new DatabaseSync(join(convDir, `${s.id}.db`))
        s.db.exec(
          'PRAGMA journal_mode=WAL; ' +
          'CREATE TABLE IF NOT EXISTS gen_metadata ' +
          '(idx integer PRIMARY KEY, data blob, size integer NOT NULL DEFAULT 0); ' +
          'CREATE TABLE IF NOT EXISTS steps (idx integer PRIMARY KEY, step_type integer NOT NULL, step_payload blob);',
        )
        writeFileSync(join(brainDir, 'note.md'), 'fake session')
      }
      if (s.mcp) {
        await mcp(s.mcp, {
          jsonrpc: '2.0',
          id: ++rpcId,
          method: 'initialize',
          params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'fake', version: '0' } },
        })
        s.tools = (
          await mcp(s.mcp, { jsonrpc: '2.0', id: ++rpcId, method: 'tools/list', params: {} })
        ).result.tools.map((t) => t.name)
      }
      return send({
        jsonrpc: '2.0',
        id,
        result: {
          sessionId: s.id,
          _meta: { antigravity: { tier: { id: 'test-ultra', name: 'Google AI Ultra' } } },
          configOptions: configOptions(s),
          models: { availableModels: availableModels(), currentModelId: `${s.model}-${s.level}` },
        },
      })
    }
    const s = sessions.get(params?.sessionId)
    if (method === 'session/set_config_option') {
      if (!s) {
        const message = `session "${params?.sessionId}" not found`
        return send({ jsonrpc: '2.0', id, error: { code: -32002, message } })
      }
      if (params.configId === 'model') s.model = params.value
      if (params.configId === 'thought_level') {
        if (s.model.startsWith('gpt-oss') || s.model.startsWith('gemini-pro-orchestrator')) {
          const message = `Thinking level "${params.value}" is not offered for model "${s.model}"`
          return send({ jsonrpc: '2.0', id, error: { code: -32602, message } })
        }
        s.level = params.value
      }
      return send({ jsonrpc: '2.0', id, result: { configOptions: configOptions(s) } })
    }
    if (method === 'session/prompt') {
      if (!s) {
        const message = `session "${params?.sessionId}" not found`
        return send({ jsonrpc: '2.0', id, error: { code: -32002, message } })
      }
      const text = params.prompt.filter((b) => b.type === 'text').map((b) => b.text).join('')
      if (logFile) {
        const entry = {
          session: s.id, text, images: params.prompt.filter((b) => b.type === 'image').length,
          tools: s.tools, model: s.model, level: s.level, system: s.system,
        }
        appendFileSync(logFile, `${JSON.stringify(entry)}\n`)
      }
      s.cancelled = false
      const result = await runPrompt(s, text)
      if (text.includes('DROP_SESSION')) {
        s.db?.close()
        sessions.delete(s.id)
      }
      return send({ jsonrpc: '2.0', id, result })
    }
    if (method === 'session/close') {
      s?.db?.close()
      sessions.delete(params.sessionId)
      return send({ jsonrpc: '2.0', id, result: {} })
    }
    send({ jsonrpc: '2.0', id, error: { code: -32601, message: `unknown ${method}` } })
  } catch (error) {
    send({ jsonrpc: '2.0', id, error: { code: -32603, message: String(error?.message ?? error) } })
  }
}

rl.on('line', (line) => {
  const task = handleLine(line).finally(() => inFlight.delete(task))
  inFlight.add(task)
})
rl.on('close', () => {
  for (const s of sessions.values()) cancelSession(s)
  void Promise.allSettled([...inFlight]).then(() => {
    for (const s of sessions.values()) { try { s.db?.close() } catch {} }
    process.exit(0)
  })
})
