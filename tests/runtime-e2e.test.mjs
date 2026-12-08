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

function tapStdout(baseSpawn, rules) {
  return (argv, cwd) => {
    const child = baseSpawn(argv, cwd)
    child.stdout.on('data', (chunk) => {
      const text = chunk.toString('utf8')
      for (const { match, onMatch } of rules) {
        if (match(text)) onMatch(child)
      }
    })
    return child
  }
}

function readPromptLog(logFile) {
  return readFileSync(logFile, 'utf8').trim().split('\n').map((l) => JSON.parse(l))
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
  const { runtime } = makeRuntime(t, {
    relayAfterMs: 1,
    spawnAcp: tapStdout(spawnFakeAgy(), [
      { match: (text) => text.includes('pi_await_result'), onMatch: onRelayRequested },
      { match: (text) => text.includes('still running') && text.includes('agent_message_chunk'), onMatch: onPrematureEnded },
    ]),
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

test('E2E -32002 unknown session triggers needsRebuild on both prompt and config-option paths', async (t) => {
  const logFile = join(tempDir(t, 'pi-log-32002-'), 'prompts.jsonl')
  const { runtime } = makeRuntime(t, { env: { FAKE_AGY_LOG: logFile } })

  // Turn 1 succeeds on s1 and drops s1 server-side.
  const u1 = msg('u1', 'user', 'DROP_SESSION first')
  const r1 = await collectChunks(runtime.stream({ model: 'gemini-4-argon', messages: [u1], sessionId: 'conv-unk' }))
  const a1 = msg('a1', 'assistant', r1.filter((c) => c.type === 'text-delta').map((c) => c.text).join(''), {
    source: { kind: 'model', provider: 'antigravity-acp' },
  })

  // Turn 2 hits -32002 on session/prompt -> marks needsRebuild.
  const u2 = msg('u2', 'user', 'fail-on-prompt')
  await assert.rejects(() =>
    collectChunks(runtime.stream({ model: 'gemini-4-argon', messages: [u1, a1, u2], sessionId: 'conv-unk' })),
  )

  // Turn 3 rebuilds cleanly into a new session s2 with <pi_history>, then drops s2.
  const u3 = msg('u3', 'user', 'DROP_SESSION rebuilt')
  const r3 = await collectChunks(runtime.stream({ model: 'gemini-4-argon', messages: [u1, a1, u3], sessionId: 'conv-unk' }))
  const a3 = msg('a3', 'assistant', r3.filter((c) => c.type === 'text-delta').map((c) => c.text).join(''), {
    source: { kind: 'model', provider: 'antigravity-acp' },
  })

  // Turn 4 switches model on dropped s2 -> hits -32002 on session/set_config_option -> marks needsRebuild.
  const u4 = msg('u4', 'user', 'fail-on-config')
  await assert.rejects(() =>
    collectChunks(runtime.stream({ model: 'claude-sonnet-5-5', messages: [u1, a1, u3, a3, u4], sessionId: 'conv-unk' })),
  )

  // Turn 5 rebuilds cleanly into s3.
  const u5 = msg('u5', 'user', 'after-config-rebuild')
  await collectChunks(runtime.stream({ model: 'claude-sonnet-5-5', messages: [u1, a1, u3, a3, u5], sessionId: 'conv-unk' }))

  const entries = readPromptLog(logFile)
  assert.equal(entries.length, 3)
  assert.notEqual(entries[0].session, entries[1].session)
  assert.match(entries[1].text, /<pi_history>/)
  assert.notEqual(entries[1].session, entries[2].session)
  assert.match(entries[2].text, /<pi_history>/)
})

test('E2E mid-session model switch isolates metaFloorIdx so old contextWindow does not leak', async (t) => {
  const { runtime } = makeRuntime(t)

  const u1 = msg('u1', 'user', 'MAXCTX 512000 turn1')
  const r1 = await collectChunks(runtime.stream({ model: 'gemini-4-argon', messages: [u1], sessionId: 'conv-floor' }))
  assert.equal(runtime.contextWindowFor('gemini-4-argon'), 512_000)

  const a1 = msg('a1', 'assistant', r1.filter((c) => c.type === 'text-delta').map((c) => c.text).join(''), {
    source: { kind: 'model', provider: 'antigravity-acp' },
  })
  const u2 = msg('u2', 'user', 'NOMAXCTX turn2')
  const r2 = await collectChunks(
    runtime.stream({ model: 'claude-sonnet-5-5', messages: [u1, a1, u2], sessionId: 'conv-floor' }),
  )
  // Switching models advanced metaFloorIdx past row 0, so claude-sonnet-5-5 does not inherit 512_000.
  assert.equal(runtime.contextWindowFor('claude-sonnet-5-5'), 0)

  const a2 = msg('a2', 'assistant', r2.filter((c) => c.type === 'text-delta').map((c) => c.text).join(''), {
    source: { kind: 'model', provider: 'antigravity-acp' },
  })
  const u3 = msg('u3', 'user', 'MAXCTX 256000 turn3')
  await collectChunks(
    runtime.stream({ model: 'claude-sonnet-5-5', messages: [u1, a1, u2, a2, u3], sessionId: 'conv-floor' }),
  )
  assert.equal(runtime.contextWindowFor('claude-sonnet-5-5'), 256_000)
  assert.equal(runtime.contextWindowFor('gemini-4-argon'), 512_000)
})

test('E2E parked turn invalidates and rebuilds on model, effort, or history change', async (t) => {
  const logFile = join(tempDir(t, 'pi-log-park-'), 'prompts.jsonl')
  const { runtime } = makeRuntime(t, { env: { FAKE_AGY_LOG: logFile } })

  // Model change invalidates parked turn.
  const u1 = msg('u1', 'user', 'CALL bash {"command":"x"}')
  const p1 = await collectChunks(
    runtime.stream({ model: 'gemini-4-argon', reasoningEffort: 'high', messages: [u1], tools: [BASH_TOOL], sessionId: 'park-model' }),
  )
  const c1 = p1.find((c) => c.type === 'block-end' && c.block.type === 'tool-call').block
  const r1 = await collectChunks(
    runtime.stream({
      model: 'claude-sonnet-5-5',
      reasoningEffort: 'high',
      messages: [
        u1,
        { id: 'a1', role: 'assistant', source: { kind: 'model', provider: 'antigravity-acp' }, content: [c1] },
        { id: 't1', role: 'tool', toolCallId: c1.id, content: [{ type: 'text', text: 'ok' }] },
      ],
      tools: [BASH_TOOL],
      sessionId: 'park-model',
    }),
  )
  assert.equal(r1.at(-1)?.reason.kind, 'stop')

  // Effort change invalidates parked turn.
  const u2 = msg('u2', 'user', 'CALL bash {"command":"y"}')
  const p2 = await collectChunks(
    runtime.stream({ model: 'gemini-4-argon', reasoningEffort: 'high', messages: [u2], tools: [BASH_TOOL], sessionId: 'park-effort' }),
  )
  const c2 = p2.find((c) => c.type === 'block-end' && c.block.type === 'tool-call').block
  const r2 = await collectChunks(
    runtime.stream({
      model: 'gemini-4-argon',
      reasoningEffort: 'low',
      messages: [
        u2,
        { id: 'a2', role: 'assistant', source: { kind: 'model', provider: 'antigravity-acp' }, content: [c2] },
        { id: 't2', role: 'tool', toolCallId: c2.id, content: [{ type: 'text', text: 'ok' }] },
      ],
      tools: [BASH_TOOL],
      sessionId: 'park-effort',
    }),
  )
  assert.equal(r2.at(-1)?.reason.kind, 'stop')

  // History edit invalidates parked turn.
  const u3 = msg('u3', 'user', 'CALL bash {"command":"z"}')
  await collectChunks(
    runtime.stream({ model: 'gemini-4-argon', messages: [u3], tools: [BASH_TOOL], sessionId: 'park-hist' }),
  )
  const r3 = await collectChunks(
    runtime.stream({ model: 'gemini-4-argon', messages: [msg('u3-edited', 'user', 'changed')], tools: [BASH_TOOL], sessionId: 'park-hist' }),
  )
  assert.equal(r3.at(-1)?.reason.kind, 'stop')

  const entries = readPromptLog(logFile)
  assert.equal(entries.length, 6)
  assert.notEqual(entries[0].session, entries[1].session)
  assert.notEqual(entries[2].session, entries[3].session)
  assert.notEqual(entries[4].session, entries[5].session)
})

test('E2E runPrelude executes oversized instructions and marks needsRebuild on prelude failure or abort', async (t) => {
  const logFile = join(tempDir(t, 'pi-log-prelude-'), 'prompts.jsonl')
  const { promise: preludeStarted, resolve: onPreludeStarted } = Promise.withResolvers()
  const { runtime } = makeRuntime(t, {
    spawnAcp: tapStdout(spawnFakeAgy({ FAKE_AGY_LOG: logFile }), [
      { match: (text) => text.includes('thinking('), onMatch: onPreludeStarted },
    ]),
  })

  // Happy path: oversized system triggers prelude + final prompt on the same session.
  const bigSystem = 'S'.repeat(185_000)
  const ok = await collectChunks(
    runtime.stream({ model: 'gemini-4-argon', system: bigSystem, messages: [msg('u1', 'user', 'hello')], sessionId: 'conv-pre-ok' }),
  )
  assert.equal(ok.at(-1)?.reason.kind, 'stop')

  // Prelude failure sets needsRebuild so next turn opens a fresh session.
  await assert.rejects(() =>
    collectChunks(
      runtime.stream({
        model: 'gemini-4-argon',
        system: `PROMPT_ERR\n${bigSystem}`,
        messages: [msg('u2', 'user', 'after-err')],
        sessionId: 'conv-pre-err',
      }),
    ),
  )
  const afterErr = await collectChunks(
    runtime.stream({ model: 'gemini-4-argon', system: 'small', messages: [msg('u2b', 'user', 'recover')], sessionId: 'conv-pre-err' }),
  )
  assert.equal(afterErr.at(-1)?.reason.kind, 'stop')

  // Prelude abort cancels and sets needsRebuild so next turn opens a fresh session.
  const ac = new AbortController()
  const { promise: waitAbortPrelude, resolve: onAbortPrelude } = Promise.withResolvers()
  const abortLog = join(tempDir(t, 'pi-log-pre-abort-'), 'prompts.jsonl')
  const { runtime: abortRt } = makeRuntime(t, {
    spawnAcp: tapStdout(spawnFakeAgy({ FAKE_AGY_LOG: abortLog }), [
      { match: (text) => text.includes('thinking('), onMatch: onAbortPrelude },
    ]),
  })
  const abortStreamP = collectChunks(
    abortRt.stream({
      model: 'gemini-4-argon',
      system: `WAIT_CANCEL\n${bigSystem}`,
      messages: [msg('u3', 'user', 'never-sent')],
      sessionId: 'conv-pre-abort',
      signal: ac.signal,
    }),
  )
  await waitAbortPrelude
  ac.abort()
  const aborted = await abortStreamP
  assert.equal(aborted.at(-1)?.reason.kind, 'aborted')

  const afterAbort = await collectChunks(
    abortRt.stream({ model: 'gemini-4-argon', system: 'small', messages: [msg('u3b', 'user', 'recover')], sessionId: 'conv-pre-abort' }),
  )
  assert.equal(afterAbort.at(-1)?.reason.kind, 'stop')
  await preludeStarted

  const entries = readPromptLog(logFile)
  assert.equal(entries[0].session, entries[1].session)
  assert.match(entries[0].text, /<system_instructions>/)
  assert.notEqual(entries[2].session, entries[3].session)

  const abortEntries = readPromptLog(abortLog)
  assert.equal(abortEntries.length, 2)
  assert.notEqual(abortEntries[0].session, abortEntries[1].session)
})

test('E2E monotonic idle sweep resists clock jumps from sleep and tears down idle process past TTL', async (t) => {
  let clock = 10_000
  const { runtime } = makeRuntime(t, {
    config: { idleSessionTtlMs: 200_000 },
    monotonicNow: () => clock,
  })

  await collectChunks(runtime.stream({ model: 'gemini-4-argon', messages: [msg('u1', 'user', 'hi')], sessionId: 'conv-idle' }))
  assert.equal(runtime.status().liveSessions, 1)
  assert.equal(runtime.status().state, 'ready')

  // A 1-hour monotonic jump (simulating OS sleep) is capped at 2x sweep interval (120s <= 200s TTL).
  clock += 3_600_000
  await runtime.sweep()
  assert.equal(runtime.status().liveSessions, 1)
  assert.equal(runtime.status().state, 'ready')

  // Advancing another 100s crosses 200s TTL -> evicts session and tears down idle process.
  clock += 100_000
  await runtime.sweep()
  assert.equal(runtime.status().liveSessions, 0)
  assert.equal(runtime.status().state, 'idle')
})

test('E2E onProcessExit cleans up crashed process and rebuilds conversation on the next turn', async (t) => {
  const logFile = join(tempDir(t, 'pi-log-crash-'), 'prompts.jsonl')
  const baseSpawn = spawnFakeAgy({ FAKE_AGY_LOG: logFile })
  const children = []
  const { runtime } = makeRuntime(t, {
    spawnAcp: (argv, cwd) => {
      const child = baseSpawn(argv, cwd)
      children.push(child)
      return child
    },
  })

  const u1 = msg('u1', 'user', 'before crash')
  const r1 = await collectChunks(runtime.stream({ model: 'gemini-4-argon', messages: [u1], sessionId: 'conv-crash' }))
  const a1 = msg('a1', 'assistant', r1.filter((c) => c.type === 'text-delta').map((c) => c.text).join(''), {
    source: { kind: 'model', provider: 'antigravity-acp' },
  })
  assert.equal(children.length, 1)

  // Crash the ACP child mid-turn.
  const u2 = msg('u2', 'user', 'WAIT_CANCEL')
  const gen = runtime.stream({ model: 'gemini-4-argon', messages: [u1, a1, u2], sessionId: 'conv-crash' })
  const first = await gen.next()
  assert.equal(first.done, false)
  children[0].terminate()
  await assert.rejects(() => collectChunks(gen), (err) => err.code === 'TRANSPORT')
  assert.equal(runtime.status().state, 'error')
  assert.equal(runtime.status().liveSessions, 0)

  // Next turn spawns a fresh ACP child and rebuilds history cleanly.
  const u3 = msg('u3', 'user', 'after crash')
  const r3 = await collectChunks(runtime.stream({ model: 'gemini-4-argon', messages: [u1, a1, u3], sessionId: 'conv-crash' }))
  assert.equal(r3.at(-1)?.reason.kind, 'stop')
  assert.equal(children.length, 2)
  assert.equal(runtime.status().state, 'ready')

  const entries = readPromptLog(logFile)
  assert.notEqual(entries[0].session, entries.at(-1).session)
  assert.match(entries.at(-1).text, /<pi_history>/)
})
