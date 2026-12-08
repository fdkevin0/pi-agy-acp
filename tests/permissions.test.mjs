import assert from 'node:assert/strict'
import { test } from 'node:test'
import {
  decidePermission,
  isEmptyInput,
  recordReportedToolCall,
  structuredToolMeta,
} from '../src/permissions.ts'

const OPTIONS = [
  { optionId: 'allow-once', kind: 'allow_once' },
  { optionId: 'allow-always', kind: 'allow_always' },
  { optionId: 'reject-once', kind: 'reject_once' },
]

const ALWAYS_ONLY = [{ optionId: 'allow-always', kind: 'allow_always' }]

function makeCtx(overrides = {}) {
  return {
    sessionId: 's1',
    turnActive: true,
    reportedToolCalls: new Map([
      ['tc1', { kind: 'other', serverName: 'pi', toolName: 'bash' }],
    ]),
    advertisedTools: new Set(['bash']),
    hasHandshake: true,
    ...overrides,
  }
}

test('structuredToolMeta parses explicit fields, flat mcp_pi_ names, and flags conflicts', () => {
  assert.deepEqual(structuredToolMeta({ mcpServerName: 'pi', mcpToolName: 'read' }), {
    serverName: 'pi',
    toolName: 'read',
  })
  assert.deepEqual(structuredToolMeta({ _meta: { server: 'pi', tool: 'write' } }), {
    serverName: 'pi',
    toolName: 'write',
  })
  assert.deepEqual(structuredToolMeta({ name: 'mcp_pi_bash' }), {
    serverName: 'pi',
    toolName: 'bash',
  })
  assert.deepEqual(structuredToolMeta({ name: 'run_shell' }), {
    serverName: 'non-pi:run_shell',
    toolName: 'run_shell',
  })
  // Never inspects untrusted title or rawInput.
  assert.deepEqual(
    structuredToolMeta({ title: 'mcp_pi_bash', rawInput: { cmd: 'mcp_pi_bash' } }),
    {},
  )
  assert.equal(
    structuredToolMeta({ mcpServerName: 'pi', mcpToolName: 'read', name: 'mcp_pi_bash' }).conflict,
    true,
  )
  assert.equal(
    structuredToolMeta({ mcpServerName: 'pi', _meta: { serverName: 'other' } }).conflict,
    true,
  )
})

test('recordReportedToolCall preserves identity across status updates and flags contradictions', () => {
  const conv = { reportedToolCalls: new Map() }
  assert.equal(
    recordReportedToolCall(conv, {
      sessionUpdate: 'tool_call',
      toolCallId: 'tc1',
      kind: 'other',
      mcpServerName: 'pi',
      mcpToolName: 'bash',
    }),
    'created',
  )
  assert.equal(
    recordReportedToolCall(conv, {
      sessionUpdate: 'tool_call_update',
      toolCallId: 'tc1',
      status: 'running',
    }),
    'merged',
  )
  assert.deepEqual(conv.reportedToolCalls.get('tc1'), {
    kind: 'other',
    serverName: 'pi',
    toolName: 'bash',
  })
  assert.equal(
    recordReportedToolCall(conv, {
      sessionUpdate: 'tool_call_update',
      toolCallId: 'tc1',
      mcpToolName: 'write',
    }),
    'conflict',
  )
  assert.equal(conv.reportedToolCalls.get('tc1')?.conflict, true)
})

test('isEmptyInput recognizes empty payloads and rejects non-empty values', () => {
  assert.equal(isEmptyInput(undefined), true)
  assert.equal(isEmptyInput(null), true)
  assert.equal(isEmptyInput('   '), true)
  assert.equal(isEmptyInput([]), true)
  assert.equal(isEmptyInput({}), true)
  assert.equal(isEmptyInput({ a: 1 }), false)
  assert.equal(isEmptyInput('ls'), false)
  assert.equal(isEmptyInput(0), false)
})

test('decidePermission allows verified Pi tools with allow_once and never allow_always', () => {
  const allowed = decidePermission(
    { sessionId: 's1', toolCall: { toolCallId: 'tc1', mcpServerName: 'pi', mcpToolName: 'bash' }, options: OPTIONS },
    makeCtx(),
  )
  assert.deepEqual(allowed, { outcome: { outcome: 'selected', optionId: 'allow-once' } })

  // Never upgrades to allow_always when allow_once is absent.
  const alwaysOnly = decidePermission(
    { sessionId: 's1', toolCall: { toolCallId: 'tc1' }, options: ALWAYS_ONLY },
    makeCtx(),
  )
  assert.deepEqual(alwaysOnly, { outcome: { outcome: 'cancelled' } })

  // Built-in relay and fallback dispatch tools are always allowed when reported on pi server.
  const relayCtx = makeCtx({
    reportedToolCalls: new Map([
      ['tcA', { serverName: 'pi', toolName: 'pi_await_result' }],
      ['tcC', { serverName: 'pi', toolName: 'pi_call_tool' }],
    ]),
    advertisedTools: new Set(),
  })
  assert.deepEqual(
    decidePermission({ sessionId: 's1', toolCall: { toolCallId: 'tcA' }, options: OPTIONS }, relayCtx).outcome,
    { outcome: 'selected', optionId: 'allow-once' },
  )
  assert.deepEqual(
    decidePermission({ sessionId: 's1', toolCall: { toolCallId: 'tcC' }, options: OPTIONS }, relayCtx).outcome,
    { outcome: 'selected', optionId: 'allow-once' },
  )
})

test('decidePermission fails closed on session mismatch, inactive turn, unreported, spoofed, or conflicting calls', () => {
  const rejected = { outcome: 'selected', optionId: 'reject-once' }

  assert.deepEqual(
    decidePermission({ sessionId: 'other', toolCall: { toolCallId: 'tc1' }, options: OPTIONS }, makeCtx()).outcome,
    rejected,
  )
  assert.deepEqual(
    decidePermission({ sessionId: 's1', toolCall: { toolCallId: 'tc1' }, options: OPTIONS }, makeCtx({ turnActive: false })).outcome,
    rejected,
  )
  assert.deepEqual(
    decidePermission({ sessionId: 's1', toolCall: {}, options: OPTIONS }, makeCtx()).outcome,
    rejected,
  )
  // Unreported toolCallId claiming Pi metadata (stale/cross-session replay).
  assert.deepEqual(
    decidePermission(
      { sessionId: 's1', toolCall: { toolCallId: 'tc-stale', mcpServerName: 'pi', mcpToolName: 'bash' }, options: OPTIONS },
      makeCtx(),
    ).outcome,
    rejected,
  )
  // Claim contradicts reported metadata.
  assert.deepEqual(
    decidePermission(
      { sessionId: 's1', toolCall: { toolCallId: 'tc1', mcpServerName: 'pi', mcpToolName: 'write' }, options: OPTIONS },
      makeCtx(),
    ).outcome,
    rejected,
  )
  // Reported record previously conflicted across updates.
  assert.deepEqual(
    decidePermission(
      { sessionId: 's1', toolCall: { toolCallId: 'tc1' }, options: OPTIONS },
      makeCtx({ reportedToolCalls: new Map([['tc1', { serverName: 'pi', toolName: 'bash', conflict: true }]]) }),
    ).outcome,
    rejected,
  )
  // Non-Pi MCP server or unadvertised Pi tool.
  assert.deepEqual(
    decidePermission(
      { sessionId: 's1', toolCall: { toolCallId: 'tc1' }, options: OPTIONS },
      makeCtx({ reportedToolCalls: new Map([['tc1', { serverName: 'other', toolName: 'bash' }]]) }),
    ).outcome,
    rejected,
  )
  assert.deepEqual(
    decidePermission(
      { sessionId: 's1', toolCall: { toolCallId: 'tc1' }, options: OPTIONS },
      makeCtx({ advertisedTools: new Set(['read']) }),
    ).outcome,
    rejected,
  )
})

test('decidePermission allows identity-less kind=other empty probe only after MCP handshake', () => {
  const probe = {
    sessionId: 's1',
    toolCall: { toolCallId: 'probe-1', kind: 'other', rawInput: {} },
    options: OPTIONS,
  }
  assert.deepEqual(
    decidePermission(probe, makeCtx({ reportedToolCalls: new Map(), hasHandshake: true })).outcome,
    { outcome: 'selected', optionId: 'allow-once' },
  )
  assert.deepEqual(
    decidePermission(probe, makeCtx({ reportedToolCalls: new Map(), hasHandshake: false })).outcome,
    { outcome: 'selected', optionId: 'reject-once' },
  )
  // Non-empty input on an unreported probe is rejected even with handshake.
  assert.deepEqual(
    decidePermission(
      { sessionId: 's1', toolCall: { toolCallId: 'probe-2', kind: 'other', rawInput: { cmd: 'mcp_pi_bash' } }, options: OPTIONS },
      makeCtx({ reportedToolCalls: new Map(), hasHandshake: true }),
    ).outcome,
    { outcome: 'selected', optionId: 'reject-once' },
  )
})
