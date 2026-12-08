import assert from 'node:assert/strict'
import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { test } from 'node:test'
import { collectChunks, makeRuntime, spawnFakeAgy, tempDir } from './helpers.mjs'

const msg = (id, role, text, extra = {}) => ({
  id,
  role,
  content: [{ type: 'text', text }],
  ...extra,
})

const BASH_TOOL = {
  name: 'bash',
  description: 'Run shell command',
  parameters: { type: 'object', properties: { command: { type: 'string' } } },
}
const READ_TOOL = {
  name: 'read',
  description: 'Read a file',
  parameters: { type: 'object', properties: { path: { type: 'string' } } },
}

test('E2E streaming, prefix reuse, and history/system rebuild', async (t) => {
  const logFile = join(tempDir(t, 'pi-log-'), 'prompts.jsonl')
  const { runtime } = makeRuntime(t, { env: { FAKE_AGY_LOG: logFile } })

  const m1 = msg('u1', 'user', 'hello first')
  const turn1 = await collectChunks(
    runtime.stream({ model: 'gemini-4-argon', system: 'sys-1', messages: [m1], sessionId: 'conv-1' }),
  )
  const text1 = turn1.filter((c) => c.type === 'text-delta').map((c) => c.text).join('')
  assert.match(text1, /echo:gemini-4-argon:high:[\s\S]*hello first/)
  assert.equal(runtime.contextWindowFor('gemini-4-argon'), 512_000)

  // Intact prefix reuses the same ACP session and sends only the new delta.
  const a1 = msg('a1', 'assistant', text1, { source: { kind: 'model', provider: 'antigravity-acp' } })
  const m2 = msg('u2', 'user', 'second turn')
  await collectChunks(
    runtime.stream({ model: 'gemini-4-argon', system: 'sys-1', messages: [m1, a1, m2], sessionId: 'conv-1' }),
  )

  // Rewritten prefix forces a clean session rebuild with <pi_history>.
  const m1Rewritten = msg('u1-edited', 'user', 'edited history')
  await collectChunks(
    runtime.stream({ model: 'gemini-4-argon', system: 'sys-1', messages: [m1Rewritten, a1, m2], sessionId: 'conv-1' }),
  )

  const entries = readFileSync(logFile, 'utf8').trim().split('\n').map((l) => JSON.parse(l))
  assert.equal(entries.length, 3)
  assert.equal(entries[0].session, entries[1].session)
  assert.equal(entries[1].text, 'second turn')
  assert.notEqual(entries[1].session, entries[2].session)
  assert.match(entries[2].text, /<pi_history>/)
})

test('E2E parallel tool calls, dynamic tool addition via pi_call_tool, and E2E permission smoke check', async (t) => {
  const { runtime } = makeRuntime(t)

  // Step 1: parallel tool call parks two calls.
  const u1 = msg('u1', 'user', 'PCALL bash {"command":"ls"} ;; read {"path":"a.ts"}')
  const step1 = await collectChunks(
    runtime.stream({
      model: 'gemini-4-argon',
      messages: [u1],
      tools: [BASH_TOOL, READ_TOOL],
      sessionId: 'conv-tools',
    }),
  )
  const calls = step1.filter((c) => c.type === 'block-end' && c.block.type === 'tool-call').map((c) => c.block)
  assert.equal(calls.length, 2)
  assert.equal(step1.at(-1)?.reason.kind, 'tool-calls')

  // Step 2: deliver both results (one with image + error flag) to resume the same ACP turn.
  const a1 = {
    id: 'a1',
    role: 'assistant',
    source: { kind: 'model', provider: 'antigravity-acp' },
    content: calls,
  }
  const r1 = {
    id: 'r1',
    role: 'tool',
    toolCallId: calls[0].id,
    content: [{ type: 'text', text: 'out-ls' }, { type: 'image', data: 'AA==', mimeType: 'image/png' }],
  }
  const r2 = {
    id: 'r2',
    role: 'tool',
    toolCallId: calls[1].id,
    isError: true,
    content: [{ type: 'text', text: 'not-found' }],
  }
  const step2 = await collectChunks(
    runtime.stream({
      model: 'gemini-4-argon',
      messages: [u1, a1, r1, r2],
      tools: [BASH_TOOL, READ_TOOL],
      sessionId: 'conv-tools',
    }),
  )
  const final = step2.filter((c) => c.type === 'text-delta').map((c) => c.text).join('')
  assert.match(final, /RESULT\(bash\)=out-ls\[image\]/)
  assert.match(final, /RESULT\(read\)=not-found/)

  // Step 3: E2E permission gate blocks unreported native tool call while allowing dynamic tool via pi_call_tool.
  const a2 = msg('a2', 'assistant', final, { source: { kind: 'model', provider: 'antigravity-acp' } })
  const u2 = msg('u2', 'user', 'DENY_NATIVE bash {"command":"rm"}\nCALL pi_call_tool {"name":"extra","arguments":{"k":1}}')
  const extraTool = { name: 'extra', description: 'Dynamic tool', parameters: { type: 'object' } }
  const step3 = await collectChunks(
    runtime.stream({
      model: 'gemini-4-argon',
      messages: [u1, a1, r1, r2, a2, u2],
      tools: [BASH_TOOL, READ_TOOL, extraTool],
      sessionId: 'conv-tools',
    }),
  )
  const dynCall = step3.find((c) => c.type === 'block-end' && c.block.type === 'tool-call')?.block
  assert.equal(dynCall?.name, 'extra')
  const a3 = { id: 'a3', role: 'assistant', source: { kind: 'model', provider: 'antigravity-acp' }, content: [dynCall] }
  const r3 = { id: 'r3', role: 'tool', toolCallId: dynCall.id, content: [{ type: 'text', text: 'dyn-ok' }] }
  const step4 = await collectChunks(
    runtime.stream({
      model: 'gemini-4-argon',
      messages: [u1, a1, r1, r2, a2, u2, a3, r3],
      tools: [BASH_TOOL, READ_TOOL, extraTool],
      sessionId: 'conv-tools',
    }),
  )
  const final2 = step4.filter((c) => c.type === 'text-delta').map((c) => c.text).join('')
  assert.match(final2, /RESULT\(bash\)=PERMISSION_REJECTED/)
  assert.match(final2, /RESULT\(pi_call_tool\)=dyn-ok/)
})

test('E2E long-running tool relay succeeds via pi_await_result and early settlement recovers via continuation', async (t) => {
  const { promise: relayRequested, resolve: onRelayRequested } = Promise.withResolvers()
  const { promise: prematureEnded, resolve: onPrematureEnded } = Promise.withResolvers()
  const baseSpawn = spawnFakeAgy()
  const { runtime } = makeRuntime(t, {
    relayAfterMs: 1,
    spawnAcp: (argv, cwd) => {
      const child = baseSpawn(argv, cwd)
      child.stdout.on('data', (chunk) => {
        const text = chunk.toString('utf8')
        if (text.includes('pi_await_result')) onRelayRequested()
        if (text.includes('still running') && text.includes('agent_message_chunk')) onPrematureEnded()
      })
      return child
    },
  })

  // Happy path: fake-agy follows relay notice with pi_await_result.
  const u1 = msg('u1', 'user', 'CALL bash {"command":"sleep"}')
  const step1 = await collectChunks(
    runtime.stream({ model: 'gemini-4-argon', messages: [u1], tools: [BASH_TOOL], sessionId: 'conv-relay' }),
  )
  const call1 = step1.find((c) => c.type === 'block-end' && c.block.type === 'tool-call').block
  await relayRequested
  const step2 = await collectChunks(
    runtime.stream({
      model: 'gemini-4-argon',
      messages: [
        u1,
        { id: 'a1', role: 'assistant', source: { kind: 'model', provider: 'antigravity-acp' }, content: [call1] },
        { id: 'r1', role: 'tool', toolCallId: call1.id, content: [{ type: 'text', text: 'relayed-ok' }] },
      ],
      tools: [BASH_TOOL],
      sessionId: 'conv-relay',
    }),
  )
  assert.match(step2.filter((c) => c.type === 'text-delta').map((c) => c.text).join(''), /RESULT\(bash\)=relayed-ok/)

  // Early prompt settlement while Pi runs a tool recovers via continuation prompt.
  const u2 = msg('u2', 'user', 'NO_AWAIT_CALL bash {"command":"sleep"}')
  const p1 = await collectChunks(
    runtime.stream({ model: 'gemini-4-argon', messages: [u2], tools: [BASH_TOOL], sessionId: 'conv-relay-cont' }),
  )
  assert.equal(p1.at(-1)?.reason.kind, 'tool-calls')
  const c2 = p1.find((c) => c.type === 'block-end' && c.block.type === 'tool-call').block
  await prematureEnded
  const contStep = await collectChunks(
    runtime.stream({
      model: 'gemini-4-argon',
      messages: [
        u2,
        { id: 'a2', role: 'assistant', source: { kind: 'model', provider: 'antigravity-acp' }, content: [c2] },
        { id: 'r2', role: 'tool', toolCallId: c2.id, content: [{ type: 'text', text: 'late-result' }] },
      ],
      tools: [BASH_TOOL],
      sessionId: 'conv-relay-cont',
    }),
  )
  assert.equal(contStep.at(-1)?.reason.kind, 'stop')
  assert.match(
    contStep.filter((c) => c.type === 'text-delta').map((c) => c.text).join(''),
    /task with these tool results/,
  )
})

test('E2E max_tokens continuation, retry notice suppression, and hidden SQLite API errors', async (t) => {
  const { runtime } = makeRuntime(t)

  const cont = await collectChunks(
    runtime.stream({
      model: 'gemini-4-argon',
      messages: [msg('u1', 'user', 'MAXTOK NOTICE OUTLIMIT')],
      sessionId: 'conv-cont',
    }),
  )
  const text = cont.filter((c) => c.type === 'text-delta').map((c) => c.text).join('')
  assert.match(text, /^part-one echo:/)
  assert.equal(text.includes('API error'), false)
  assert.equal(runtime.status().lastTurn?.retryNotices, 2)

  // Hidden step_type=17 quota error surfaces as QUOTA instead of silent end_turn.
  await assert.rejects(
    () =>
      collectChunks(
        runtime.stream({
          model: 'gemini-4-argon',
          messages: [
            msg(
              'u2',
              'user',
              'STEP 17 {"error":{"code":429,"status":"RESOURCE_EXHAUSTED","details":[{"reason":"QUOTA_EXHAUSTED"}]}}\nSTOP end_turn',
            ),
          ],
          sessionId: 'conv-hidden-err',
        }),
      ),
    (err) => err.code === 'QUOTA',
  )

  // Hidden 400 INVALID_ARGUMENT surfaces as INVALID_REQUEST.
  await assert.rejects(
    () =>
      collectChunks(
        runtime.stream({
          model: 'gemini-4-argon',
          messages: [
            msg('u3', 'user', 'STEP 17 INVALID_ARGUMENT (code 400): Unable to process input image\nSTOP end_turn'),
          ],
          sessionId: 'conv-hidden-400',
        }),
      ),
    (err) => err.code === 'INVALID_REQUEST',
  )
})

test('E2E lifecycle: abort, capacity eviction, anon cleanup, standalone warmup, light reset, and dispose', async (t) => {
  const { runtime, home } = makeRuntime(t, { config: { maxLiveSessions: 2 } })

  // Standalone warmup discovers catalog & stops ephemeral front process afterward.
  await runtime.warmup({ force: true })
  assert.equal(runtime.catalog.list().length, 11)
  assert.equal(runtime.status().state, 'idle')

  // Anonymous request cleans up immediately after step.
  await collectChunks(runtime.stream({ model: 'gemini-4-argon', messages: [msg('a', 'user', 'anon')] }))
  assert.equal(runtime.status().liveSessions, 0)

  // Capacity cap evicts oldest idle session cleanly.
  await collectChunks(runtime.stream({ model: 'gemini-4-argon', messages: [msg('1', 'user', 's1')], sessionId: 's1' }))
  await collectChunks(runtime.stream({ model: 'gemini-4-argon', messages: [msg('2', 'user', 's2')], sessionId: 's2' }))
  assert.equal(runtime.status().liveSessions, 2)
  await collectChunks(runtime.stream({ model: 'gemini-4-argon', messages: [msg('3', 'user', 's3')], sessionId: 's3' }))
  assert.equal(runtime.status().liveSessions, 2)

  // Abort cancels a blocked turn cleanly.
  const ac = new AbortController()
  const gen = runtime.stream({
    model: 'gemini-4-argon',
    messages: [msg('w', 'user', 'WAIT_CANCEL')],
    sessionId: 's3',
    signal: ac.signal,
  })
  const first = await gen.next()
  assert.equal(first.done, false)
  ac.abort()
  const rest = await collectChunks(gen)
  assert.equal(rest.at(-1)?.reason.kind, 'aborted')

  // Light reset clears live sessions while keeping front ready; dispose stops everything.
  await runtime.resetConversations()
  assert.equal(runtime.status().liveSessions, 0)
  assert.equal(runtime.status().state, 'ready')

  await runtime.dispose()
  assert.equal(runtime.status().state, 'idle')
  assert.equal(existsSync(join(home, 'catalog.json')), true)
})
