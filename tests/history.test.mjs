import assert from 'node:assert/strict'
import { test } from 'node:test'
import {
  EMPTY_INPUT_CONTINUATION,
  openingPrompts,
  PRELUDE_CHUNK_BYTES,
  renderSessionInstructions,
  renderTranscript,
  replayPrompt,
  splitSystem,
} from '../src/history.ts'
import {
  compactBridgeTool,
  consumeToolDelta,
  MAX_EAGER_BRIDGE_TOOL_BYTES,
} from '../src/mcp-bridge.ts'
import { digest } from '../src/util.ts'

test('splitSystem extracts leading system messages and keeps mid-conversation system updates in history', () => {
  const split = splitSystem({
    model: 'gemini-4-argon',
    system: 'top',
    messages: [
      { role: 'system', content: [{ type: 'text', text: 'lead' }] },
      { role: 'user', content: [{ type: 'text', text: 'hi' }] },
      { role: 'system', content: [{ type: 'text', text: 'update' }] },
    ],
  })
  assert.equal(split.system, 'top\n\nlead')
  assert.equal(split.messages.length, 2)
  assert.match(renderTranscript(split.messages), /<system_update>\nupdate\n<\/system_update>/)
})

test('replayPrompt keeps newest history within budget, truncates oversized newest tool result on UTF-8 boundary, and handles empty input', () => {
  const history = [
    { role: 'user', content: [{ type: 'text', text: 'old-message-' + 'a'.repeat(500) }] },
    { role: 'user', content: [{ type: 'text', text: 'recent-user' }] },
  ]
  const blocks = replayPrompt(history, [], { maxHistoryBytes: 450 })
  const text = blocks.map((b) => (b.type === 'text' ? b.text : '')).join('')
  assert.match(text, /Earlier 1 history messages omitted/)
  assert.match(text, /recent-user/)
  assert.match(text, new RegExp(EMPTY_INPUT_CONTINUATION))

  const bigTool = [
    {
      role: 'tool',
      toolCallId: 'tc1',
      content: [{ type: 'text', text: '🚀'.repeat(800) }],
    },
  ]
  const truncated = replayPrompt(bigTool, [], { maxHistoryBytes: 1800 })
  const joined = truncated.map((b) => (b.type === 'text' ? b.text : '')).join('')
  assert.match(joined, /tool result truncated to fit the context replay budget/)
  assert.equal(joined.includes('\uFFFD'), false)
})

test('openingPrompts splits oversized instructions into prelude prompts instead of starving history', () => {
  const largeSystem = 'S'.repeat(1200)
  const history = [{ role: 'user', content: [{ type: 'text', text: 'remember-me' }] }]
  const input = [{ role: 'user', content: [{ type: 'text', text: 'now' }] }]
  const prompts = openingPrompts(history, input, { system: largeSystem, maxHistoryBytes: 2000 })
  assert.equal(prompts.length, 2)
  assert.match(prompts[0][0].text, /<system_instructions>/)
  assert.match(prompts[0][0].text, /Reply with only OK/)
  const finalText = prompts[1].map((b) => (b.type === 'text' ? b.text : '')).join('')
  assert.match(finalText, /remember-me/)
  assert.match(finalText, /now/)

  // Multi-chunk prelude splits cleanly under PRELUDE_CHUNK_BYTES.
  const hugeSystem = `${'line\n'.repeat(45_000)}`
  const chunked = openingPrompts([], input, { system: hugeSystem })
  assert.equal(chunked.length > 2, true)
  assert.equal(Buffer.byteLength(chunked[0][0].text, 'utf8') <= PRELUDE_CHUNK_BYTES + 256, true)
  assert.match(renderSessionInstructions('sys', [{ name: 'bash', description: 'run', inputSchema: {} }]), /<harness_tool_instructions>/)
})

test('compactBridgeTool shrinks oversized schemas below eager byte threshold while preserving structure', () => {
  const small = { name: 'read', description: 'Read a file.', inputSchema: { type: 'object', properties: { path: { type: 'string' } }, required: ['path'] } }
  assert.equal(compactBridgeTool(small), small)

  const huge = {
    name: 'edit',
    description: `${'Detailed guidance sentence. '.repeat(40)}`,
    inputSchema: {
      type: 'object',
      properties: {
        path: { type: 'string', description: 'P'.repeat(400) },
        mode: { type: 'string', enum: ['a', 'b'], description: 'M'.repeat(400) },
        content: { type: 'string', description: 'C'.repeat(400) },
      },
      required: ['path', 'mode'],
    },
  }
  const compacted = compactBridgeTool(huge)
  assert.equal(Buffer.byteLength(JSON.stringify(compacted), 'utf8') <= MAX_EAGER_BRIDGE_TOOL_BYTES, true)
  assert.deepEqual(compacted.inputSchema.required, ['path', 'mode'])
  assert.deepEqual(compacted.inputSchema.properties.mode.enum, ['a', 'b'])
})

test('consumeToolDelta emits added, updated, disabled, and restored tool updates', () => {
  const bashV1 = { name: 'bash', description: 'v1', inputSchema: { type: 'object' } }
  const bashV2 = { name: 'bash', description: 'v2', inputSchema: { type: 'object' } }
  const search = { name: 'search', description: 'find', inputSchema: { type: 'object' } }
  const conv = {
    advertisedToolDigests: new Map([['bash', digest(bashV1)]]),
    knownTools: new Map([['bash', digest(bashV1)]]),
  }

  assert.equal(consumeToolDelta(conv, [bashV1]), '')

  const addedAndUpdated = consumeToolDelta(conv, [bashV2, search])
  assert.match(addedAndUpdated, /tool updated — direct mcp_pi_bash is stale/)
  assert.match(addedAndUpdated, /tool available via mcp_pi_pi_call_tool.*"name":"search"/)

  const restoredAndDisabled = consumeToolDelta(conv, [bashV1])
  assert.match(restoredAndDisabled, /\[tool restored: mcp_pi_bash\]/)
  assert.match(restoredAndDisabled, /\[tool disabled: search\]/)
})
