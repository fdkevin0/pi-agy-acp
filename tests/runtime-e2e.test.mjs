import assert from 'node:assert/strict'
import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { test } from 'node:test'
import { collectChunks, makeRuntime, spawnFakeAgy, tempDir } from './helpers.mjs'

const msg = (id, role, text, extra = {}) => ({ id, role, content: [{ type: 'text', text }], ...extra })
const assistantText = (id, text) =>
  msg(id, 'assistant', text, { source: { kind: 'model', provider: 'antigravity-acp' } })
const assistantCalls = (id, calls) => ({
  id, role: 'assistant', source: { kind: 'model', provider: 'antigravity-acp' },
  content: calls.map((c) => ({ type: 'tool-call', id: c.id, name: c.name, arguments: JSON.stringify(c.arguments) })),
})
const textOf = (chunks) => chunks.filter((c) => c.type === 'text').map((c) => c.text).join('')
const toolCalls = (chunks) => chunks.filter((c) => c.type === 'tool-call')
const readPromptLog = (logFile) => readFileSync(logFile, 'utf8').trim().split('\n').map((l) => JSON.parse(l))

const BASH_TOOL = {
  name: 'bash', description: 'Run shell command',
  parameters: { type: 'object', properties: { command: { type: 'string' } } },
}
const READ_TOOL = {
  name: 'read', description: 'Read a file',
  parameters: { type: 'object', properties: { path: { type: 'string' } } },
}

function tapStdout(baseSpawn, rules) {
  return (argv, cwd) => {
    const child = baseSpawn(argv, cwd)
    child.stdout.on('data', (chunk) => {
      const text = chunk.toString('utf8')
      for (const { match, onMatch } of rules) if (match(text)) onMatch(child)
    })
    return child
  }
}

test('E2E streaming, prefix reuse, and history/system rebuild', async (t) => {
  const logFile = join(tempDir(t, 'pi-log-'), 'prompts.jsonl')
  const { runtime } = makeRuntime(t, { env: { FAKE_AGY_LOG: logFile } })

  const m1 = msg('u1', 'user', 'hello first')
  const chunks1 = await collectChunks(
    runtime.stream({ model: 'gemini-4-argon', system: 'sys-1', messages: [m1], sessionId: 'conv-1' }),
  )
  const text1 = textOf(chunks1)
  assert.match(text1, /echo:gemini-4-argon:high:[\s\S]*hello first/)
  assert.equal(runtime.contextWindowFor('gemini-4-argon'), 512_000)

  const a1 = assistantText('a1', text1)
  const m2 = msg('u2', 'user', 'second turn')
  await collectChunks(
    runtime.stream({ model: 'gemini-4-argon', system: 'sys-1', messages: [m1, a1, m2], sessionId: 'conv-1' }),
  )

  const m1Rewritten = msg('u1-edited', 'user', 'edited history')
  await collectChunks(
    runtime.stream({ model: 'gemini-4-argon', system: 'sys-1', messages: [m1Rewritten, a1, m2], sessionId: 'conv-1' }),
  )

  const entries = readPromptLog(logFile)
  assert.equal(entries.length, 3)
  assert.equal(entries[0].session, entries[1].session)
  assert.equal(entries[1].text, 'second turn')
  assert.notEqual(entries[1].session, entries[2].session)
  assert.match(entries[2].text, /<pi_history>/)
})

test('E2E parallel tool calls, dynamic tool addition via pi_call_tool, and E2E permission smoke check', async (t) => {
  const { runtime } = makeRuntime(t, { env: { FAKE_AGY_FLAT_NAMES: '1', FAKE_AGY_LAZY_MCP: '1' } })

  const u1 = msg('u1', 'user', 'PCALL bash {"command":"ls"} ;; read {"path":"a.ts"}')
  const step1 = await collectChunks(
    runtime.stream({ model: 'gemini-4-argon', messages: [u1], tools: [BASH_TOOL, READ_TOOL], sessionId: 'conv-tools' }),
  )
  const calls = toolCalls(step1)
  assert.equal(calls.length, 2)
  assert.equal(step1.at(-1)?.reason.kind, 'tool-calls')

  const a1 = assistantCalls('a1', calls)
  const r1 = {
    id: 'r1', role: 'tool', toolCallId: calls[0].id,
    content: [{ type: 'text', text: 'out-ls' }, { type: 'image', data: 'AA==', mimeType: 'image/png' }],
  }
  const r2 = {
    id: 'r2', role: 'tool', toolCallId: calls[1].id, isError: true, content: [{ type: 'text', text: 'not-found' }],
  }
  const step2 = await collectChunks(runtime.stream({
    model: 'gemini-4-argon', messages: [u1, a1, r1, r2], tools: [BASH_TOOL, READ_TOOL], sessionId: 'conv-tools',
  }))
  const final = textOf(step2)
  assert.match(final, /RESULT\(bash\)=out-ls\[image\]/)
  assert.match(final, /RESULT\(read\)=not-found/)

  const a2 = assistantText('a2', final)
  const u2 = msg(
    'u2', 'user', 'DENY_NATIVE bash {"command":"rm"}\nCALL pi_call_tool {"name":"extra","arguments":{"k":1}}',
  )
  const extraTool = { name: 'extra', description: 'Dynamic tool', parameters: { type: 'object' } }
  const step3 = await collectChunks(runtime.stream({
    model: 'gemini-4-argon',
    messages: [u1, a1, r1, r2, a2, u2],
    tools: [BASH_TOOL, READ_TOOL, extraTool],
    sessionId: 'conv-tools',
  }))
  const dynCall = toolCalls(step3)[0]
  assert.equal(dynCall?.name, 'extra')
  const a3 = assistantCalls('a3', [dynCall])
  const r3 = { id: 'r3', role: 'tool', toolCallId: dynCall.id, content: [{ type: 'text', text: 'dyn-ok' }] }
  const step4 = await collectChunks(runtime.stream({
    model: 'gemini-4-argon',
    messages: [u1, a1, r1, r2, a2, u2, a3, r3],
    tools: [BASH_TOOL, READ_TOOL, extraTool],
    sessionId: 'conv-tools',
  }))
  const final2 = textOf(step4)
  assert.match(final2, /RESULT\(bash\)=PERMISSION_REJECTED/)
  assert.match(final2, /RESULT\(pi_call_tool\)=dyn-ok/)
})

test('E2E long-running tool relay succeeds via pi_await_result and early settlement recovers', async (t) => {
  const { promise: relayRequested, resolve: onRelayRequested } = Promise.withResolvers()
  const { promise: prematureEnded, resolve: onPrematureEnded } = Promise.withResolvers()
  const { runtime } = makeRuntime(t, {
    relayAfterMs: 1,
    spawnAcp: tapStdout(spawnFakeAgy(), [
      { match: (text) => text.includes('pi_await_result'), onMatch: onRelayRequested },
      {
        match: (text) => text.includes('still running') && text.includes('agent_message_chunk'),
        onMatch: onPrematureEnded,
      },
    ]),
  })

  const u1 = msg('u1', 'user', 'CALL bash {"command":"sleep"}')
  const step1 = await collectChunks(
    runtime.stream({ model: 'gemini-4-argon', messages: [u1], tools: [BASH_TOOL], sessionId: 'conv-relay' }),
  )
  const call1 = toolCalls(step1)[0]
  await relayRequested
  const r1 = { id: 'r1', role: 'tool', toolCallId: call1.id, content: [{ type: 'text', text: 'relayed-ok' }] }
  const step2 = await collectChunks(runtime.stream({
    model: 'gemini-4-argon',
    messages: [u1, assistantCalls('a1', [call1]), r1],
    tools: [BASH_TOOL],
    sessionId: 'conv-relay',
  }))
  assert.match(textOf(step2), /RESULT\(bash\)=relayed-ok/)

  const u2 = msg('u2', 'user', 'NO_AWAIT_CALL bash {"command":"sleep"}')
  const p1 = await collectChunks(
    runtime.stream({ model: 'gemini-4-argon', messages: [u2], tools: [BASH_TOOL], sessionId: 'conv-relay-cont' }),
  )
  assert.equal(p1.at(-1)?.reason.kind, 'tool-calls')
  const c2 = toolCalls(p1)[0]
  await prematureEnded
  const r2 = { id: 'r2', role: 'tool', toolCallId: c2.id, content: [{ type: 'text', text: 'late-result' }] }
  const contStep = await collectChunks(runtime.stream({
    model: 'gemini-4-argon',
    messages: [u2, assistantCalls('a2', [c2]), r2],
    tools: [BASH_TOOL],
    sessionId: 'conv-relay-cont',
  }))
  assert.equal(contStep.at(-1)?.reason.kind, 'stop')
  assert.match(textOf(contStep), /task with these tool results/)
})

test('E2E max_tokens continuation, retry notice suppression, and hidden SQLite API errors', async (t) => {
  const { runtime } = makeRuntime(t)

  const contChunks = await collectChunks(runtime.stream({
    model: 'gemini-4-argon', messages: [msg('u1', 'user', 'MAXTOK NOTICE OUTLIMIT')], sessionId: 'conv-cont',
  }))
  const text = textOf(contChunks)
  assert.match(text, /^part-one echo:/)
  assert.equal(text.includes('API error'), false)
  assert.equal(runtime.status().lastTurn?.retryNotices, 2)

  const quotaStep =
    'STEP 17 {"error":{"code":429,"status":"RESOURCE_EXHAUSTED","details":[{"reason":"QUOTA_EXHAUSTED"}]}}\n' +
    'STOP end_turn'
  await assert.rejects(
    () => collectChunks(runtime.stream({
      model: 'gemini-4-argon', messages: [msg('u2', 'user', quotaStep)], sessionId: 'conv-hidden-err',
    })),
    (err) => err.code === 'QUOTA',
  )

  const badImgStep = 'STEP 17 INVALID_ARGUMENT (code 400): Unable to process input image\nSTOP end_turn'
  await assert.rejects(
    () => collectChunks(runtime.stream({
      model: 'gemini-4-argon', messages: [msg('u3', 'user', badImgStep)], sessionId: 'conv-hidden-400',
    })),
    (err) => err.code === 'INVALID_REQUEST',
  )
})

test('E2E lifecycle: abort, capacity eviction, anon cleanup, standalone warmup, light reset, dispose', async (t) => {
  const { runtime, home } = makeRuntime(t, { config: { maxLiveSessions: 2 } })

  await runtime.warmup({ force: true })
  assert.equal(runtime.catalog.list().length, 11)
  assert.equal(runtime.status().state, 'idle')

  await collectChunks(runtime.stream({ model: 'gemini-4-argon', messages: [msg('a', 'user', 'anon')] }))
  assert.equal(runtime.status().liveSessions, 0)

  await collectChunks(
    runtime.stream({ model: 'gemini-4-argon', messages: [msg('1', 'user', 's1')], sessionId: 's1' }),
  )
  await collectChunks(
    runtime.stream({ model: 'gemini-4-argon', messages: [msg('2', 'user', 's2')], sessionId: 's2' }),
  )
  assert.equal(runtime.status().liveSessions, 2)
  await collectChunks(
    runtime.stream({ model: 'gemini-4-argon', messages: [msg('3', 'user', 's3')], sessionId: 's3' }),
  )
  assert.equal(runtime.status().liveSessions, 2)

  const ac = new AbortController()
  const gen = runtime.stream({
    model: 'gemini-4-argon', messages: [msg('w', 'user', 'WAIT_CANCEL')], sessionId: 's3', signal: ac.signal,
  })
  const first = await gen.next()
  assert.equal(first.done, false)
  ac.abort()
  const rest = await collectChunks(gen)
  assert.equal(rest.at(-1)?.reason.kind, 'aborted')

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

  const u1 = msg('u1', 'user', 'DROP_SESSION first')
  const r1 = await collectChunks(
    runtime.stream({ model: 'gemini-4-argon', messages: [u1], sessionId: 'conv-unk' }),
  )
  const a1 = assistantText('a1', textOf(r1))

  await assert.rejects(() => collectChunks(runtime.stream({
    model: 'gemini-4-argon', messages: [u1, a1, msg('u2', 'user', 'fail-on-prompt')], sessionId: 'conv-unk',
  })))

  const u3 = msg('u3', 'user', 'DROP_SESSION rebuilt')
  const r3 = await collectChunks(
    runtime.stream({ model: 'gemini-4-argon', messages: [u1, a1, u3], sessionId: 'conv-unk' }),
  )
  const a3 = assistantText('a3', textOf(r3))

  await assert.rejects(() => collectChunks(runtime.stream({
    model: 'claude-sonnet-5-5', messages: [u1, a1, u3, a3, msg('u4', 'user', 'fail-on-config')], sessionId: 'conv-unk',
  })))

  await collectChunks(runtime.stream({
    model: 'claude-sonnet-5-5',
    messages: [u1, a1, u3, a3, msg('u5', 'user', 'after-config-rebuild')],
    sessionId: 'conv-unk',
  }))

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
  const r1 = await collectChunks(
    runtime.stream({ model: 'gemini-4-argon', messages: [u1], sessionId: 'conv-floor' }),
  )
  const a1 = assistantText('a1', textOf(r1))
  assert.equal(runtime.contextWindowFor('gemini-4-argon'), 512_000)

  const u2 = msg('u2', 'user', 'NOMAXCTX turn2')
  const r2 = await collectChunks(
    runtime.stream({ model: 'claude-sonnet-5-5', messages: [u1, a1, u2], sessionId: 'conv-floor' }),
  )
  const a2 = assistantText('a2', textOf(r2))
  assert.equal(runtime.contextWindowFor('claude-sonnet-5-5'), 0)

  await collectChunks(runtime.stream({
    model: 'claude-sonnet-5-5',
    messages: [u1, a1, u2, a2, msg('u3', 'user', 'MAXCTX 256000 turn3')],
    sessionId: 'conv-floor',
  }))
  assert.equal(runtime.contextWindowFor('claude-sonnet-5-5'), 256_000)
  assert.equal(runtime.contextWindowFor('gemini-4-argon'), 512_000)
})

test('E2E parked turn invalidates and rebuilds on model, effort, or history change', async (t) => {
  const logFile = join(tempDir(t, 'pi-log-park-'), 'prompts.jsonl')
  const { runtime } = makeRuntime(t, { env: { FAKE_AGY_LOG: logFile } })

  const u1 = msg('u1', 'user', 'CALL bash {"command":"x"}')
  const p1 = await collectChunks(runtime.stream({
    model: 'gemini-4-argon', reasoningEffort: 'high', messages: [u1], tools: [BASH_TOOL], sessionId: 'park-model',
  }))
  const c1 = toolCalls(p1)[0]
  const t1 = { id: 't1', role: 'tool', toolCallId: c1.id, content: [{ type: 'text', text: 'ok' }] }
  const r1 = await collectChunks(runtime.stream({
    model: 'claude-sonnet-5-5', reasoningEffort: 'high',
    messages: [u1, assistantCalls('a1', [c1]), t1],
    tools: [BASH_TOOL], sessionId: 'park-model',
  }))
  assert.equal(r1.at(-1)?.reason.kind, 'stop')

  const u2 = msg('u2', 'user', 'CALL bash {"command":"y"}')
  const p2 = await collectChunks(runtime.stream({
    model: 'gemini-4-argon', reasoningEffort: 'high', messages: [u2], tools: [BASH_TOOL], sessionId: 'park-effort',
  }))
  const c2 = toolCalls(p2)[0]
  const t2 = { id: 't2', role: 'tool', toolCallId: c2.id, content: [{ type: 'text', text: 'ok' }] }
  const r2 = await collectChunks(runtime.stream({
    model: 'gemini-4-argon', reasoningEffort: 'low',
    messages: [u2, assistantCalls('a2', [c2]), t2],
    tools: [BASH_TOOL], sessionId: 'park-effort',
  }))
  assert.equal(r2.at(-1)?.reason.kind, 'stop')

  const u3 = msg('u3', 'user', 'CALL bash {"command":"z"}')
  await collectChunks(
    runtime.stream({ model: 'gemini-4-argon', messages: [u3], tools: [BASH_TOOL], sessionId: 'park-hist' }),
  )
  const r3 = await collectChunks(runtime.stream({
    model: 'gemini-4-argon',
    messages: [msg('u3-edited', 'user', 'changed')],
    tools: [BASH_TOOL],
    sessionId: 'park-hist',
  }))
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
    spawnAcp: tapStdout(
      spawnFakeAgy({ FAKE_AGY_LOG: logFile }),
      [{ match: (text) => text.includes('thinking('), onMatch: onPreludeStarted }],
    ),
  })

  const bigSystem = 'S'.repeat(185_000)
  const ok = await collectChunks(runtime.stream({
    model: 'gemini-4-argon', system: bigSystem, messages: [msg('u1', 'user', 'hello')], sessionId: 'conv-pre-ok',
  }))
  assert.equal(ok.at(-1)?.reason.kind, 'stop')

  await assert.rejects(() => collectChunks(runtime.stream({
    model: 'gemini-4-argon',
    system: `PROMPT_ERR\n${bigSystem}`,
    messages: [msg('u2', 'user', 'after-err')],
    sessionId: 'conv-pre-err',
  })))
  const afterErr = await collectChunks(runtime.stream({
    model: 'gemini-4-argon', system: 'small', messages: [msg('u2b', 'user', 'recover')], sessionId: 'conv-pre-err',
  }))
  assert.equal(afterErr.at(-1)?.reason.kind, 'stop')

  const ac = new AbortController()
  const { promise: waitAbortPrelude, resolve: onAbortPrelude } = Promise.withResolvers()
  const abortLog = join(tempDir(t, 'pi-log-pre-abort-'), 'prompts.jsonl')
  const { runtime: abortRt } = makeRuntime(t, {
    spawnAcp: tapStdout(
      spawnFakeAgy({ FAKE_AGY_LOG: abortLog }),
      [{ match: (text) => text.includes('thinking('), onMatch: onAbortPrelude }],
    ),
  })
  const abortStreamP = collectChunks(abortRt.stream({
    model: 'gemini-4-argon',
    system: `WAIT_CANCEL\n${bigSystem}`,
    messages: [msg('u3', 'user', 'never-sent')],
    sessionId: 'conv-pre-abort',
    signal: ac.signal,
  }))
  await waitAbortPrelude
  ac.abort()
  const aborted = await abortStreamP
  assert.equal(aborted.at(-1)?.reason.kind, 'aborted')

  const afterAbort = await collectChunks(abortRt.stream({
    model: 'gemini-4-argon', system: 'small', messages: [msg('u3b', 'user', 'recover')], sessionId: 'conv-pre-abort',
  }))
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
  const { runtime } = makeRuntime(t, { config: { idleSessionTtlMs: 200_000 }, monotonicNow: () => clock })

  await collectChunks(
    runtime.stream({ model: 'gemini-4-argon', messages: [msg('u1', 'user', 'hi')], sessionId: 'conv-idle' }),
  )
  assert.equal(runtime.status().liveSessions, 1)
  assert.equal(runtime.status().state, 'ready')

  clock += 3_600_000
  await runtime.sweep()
  assert.equal(runtime.status().liveSessions, 1)
  assert.equal(runtime.status().state, 'ready')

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
    spawnAcp: (argv, cwd) => { const child = baseSpawn(argv, cwd); children.push(child); return child },
  })

  const u1 = msg('u1', 'user', 'before crash')
  const r1 = await collectChunks(
    runtime.stream({ model: 'gemini-4-argon', messages: [u1], sessionId: 'conv-crash' }),
  )
  const a1 = assistantText('a1', textOf(r1))
  assert.equal(children.length, 1)

  const gen = runtime.stream({
    model: 'gemini-4-argon', messages: [u1, a1, msg('u2', 'user', 'WAIT_CANCEL')], sessionId: 'conv-crash',
  })
  const first = await gen.next()
  assert.equal(first.done, false)
  children[0].terminate()
  await assert.rejects(() => collectChunks(gen), (err) => err.code === 'TRANSPORT')
  assert.equal(runtime.status().state, 'error')
  assert.equal(runtime.status().liveSessions, 0)

  const r3 = await collectChunks(runtime.stream({
    model: 'gemini-4-argon', messages: [u1, a1, msg('u3', 'user', 'after crash')], sessionId: 'conv-crash',
  }))
  assert.equal(r3.at(-1)?.reason.kind, 'stop')
  assert.equal(children.length, 2)
  assert.equal(runtime.status().state, 'ready')

  const entries = readPromptLog(logFile)
  assert.notEqual(entries[0].session, entries.at(-1).session)
  assert.match(entries.at(-1).text, /<pi_history>/)
})
