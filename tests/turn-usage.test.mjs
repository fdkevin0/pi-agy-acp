import assert from 'node:assert/strict'
import { test } from 'node:test'
import {
  AcpTurn,
  classifyAgentRetryNotice,
  pumpStep,
  toTokenUsage,
} from '../src/turn.ts'
import { collectChunks } from './helpers.mjs'

test('classifyAgentRetryNotice drops transient agy notices, holds prefixes, and surfaces terminal exhaustion', () => {
  assert.equal(classifyAgentRetryNotice('\n⚠ API error (attempt 1): EOF\n'), 'drop')
  assert.equal(classifyAgentRetryNotice('⚠ API error (attempt '), 'hold')
  assert.equal(
    classifyAgentRetryNotice('There was a problem with the upstream response.\nRetries remaining: 2'),
    'drop',
  )
  assert.equal(
    classifyAgentRetryNotice('There was a problem with the upstream response.\nRetries remaining: 0'),
    'emit',
  )
  assert.equal(
    classifyAgentRetryNotice('Please keep your reasoning and response shorter.\nRetries remaining: 3'),
    'drop',
  )
  assert.equal(
    classifyAgentRetryNotice('The stream was interrupted. Please continue the task you were working on.'),
    'drop',
  )
  assert.equal(
    classifyAgentRetryNotice('Model output must contain either output text or tool calls, these cannot both be empty, please try again'),
    'drop',
  )
  assert.equal(classifyAgentRetryNotice('Please keep your reasoning'), 'hold')
  assert.equal(classifyAgentRetryNotice('Here is the solution.'), 'emit')
})

test('toTokenUsage caps prompt buckets proportionally while preserving single-call turns and cumulative output', () => {
  // Single-call turn that already fits stays unscaled.
  assert.deepEqual(
    toTokenUsage(
      { inputTokens: 1000, outputTokens: 200, cachedReadTokens: 4000, cachedWriteTokens: 500, thoughtTokens: 80 },
      1,
      { contextTokens: 10_000 },
    ),
    {
      inputTokens: 1000,
      outputTokens: 200,
      cacheReadTokens: 4000,
      cacheWriteTokens: 500,
      reasoningTokens: 80,
      totalTokens: 10_000,
    },
  )
  // Multi-call cumulative prompt buckets scale to live contextTokens preserving ratio and sum <= cap.
  const scaled = toTokenUsage(
    { inputTokens: 200_000, outputTokens: 4200, cachedReadTokens: 800_000, cachedWriteTokens: 0 },
    5,
    { contextTokens: 100_000 },
  )
  assert.equal(scaled.totalTokens, 100_000)
  assert.equal(scaled.inputTokens, 20_000)
  assert.equal(scaled.cacheReadTokens, 80_000)
  assert.equal(scaled.outputTokens, 4200)

  // Falls back to estimatedContextTokens, then final-segment average when live occupancy is absent.
  const fromEstimate = toTokenUsage(
    { inputTokens: 60_000, outputTokens: 300, cachedReadTokens: 40_000 },
    4,
    { estimatedContextTokens: 50_000 },
  )
  assert.equal(fromEstimate.totalTokens, 50_000)
  assert.equal(fromEstimate.inputTokens + fromEstimate.cacheReadTokens, 50_000)

  const fromAvg = toTokenUsage(
    { inputTokens: 4000, outputTokens: 500, cachedReadTokens: 4000 },
    4,
  )
  assert.equal(fromAvg.totalTokens, 2500)
  assert.equal(fromAvg.inputTokens + fromAvg.cacheReadTokens, 2000)
  assert.equal(toTokenUsage(undefined), undefined)
})

test('AcpTurn strips leading retry notices and avoids emitting dropped notices', async () => {
  const turn = new AcpTurn('t1')
  turn.onUpdate({
    sessionUpdate: 'agent_message_chunk',
    content: { type: 'text', text: 'Please keep your reasoning' },
  })
  turn.onUpdate({
    sessionUpdate: 'agent_message_chunk',
    content: { type: 'text', text: ' and response shorter.\nRetries remaining: 2\nActual answer' },
  })
  turn.bindPrompt(Promise.resolve({ stopReason: 'end_turn' }))

  const chunks = await collectChunks(
    pumpStep(turn, { parkSettleMs: 5, maxContinuations: 0, continuePrompt: async () => ({ stopReason: 'end_turn' }), cancel: () => {} }, undefined),
  )
  assert.equal(turn.retryNotices, 1)
  assert.deepEqual(
    chunks.filter((c) => c.type === 'text-delta').map((c) => c.text),
    ['Actual answer'],
  )
  assert.equal(chunks.at(-1)?.type, 'finish')
  assert.equal(chunks.at(-1)?.reason.kind, 'stop')
})

test('AcpTurn parks parallel tool calls, supports 1-state relay, commit guard, and duplicate await rejection', async () => {
  const turn = new AcpTurn('t2')
  const ac = new AbortController()
  let committed = 0

  const firstPromise = turn.invokeTool('bash', { cmd: 'slow' }, 10, ac.signal, (finalize) => {
    committed++
    return finalize()
  })
  const secondPromise = turn.invokeTool('read', { path: 'a.ts' }, 500, ac.signal)

  const step1 = await collectChunks(
    pumpStep(turn, { parkSettleMs: 10, maxContinuations: 0, continuePrompt: async () => ({ stopReason: 'end_turn' }), cancel: () => {} }, undefined),
  )
  const toolBlocks = step1.filter((c) => c.type === 'block-end' && c.block.type === 'tool-call')
  assert.equal(toolBlocks.length, 2)
  assert.equal(step1.at(-1)?.reason.kind, 'tool-calls')

  // First call relays after 10ms and buffers streamed text while relaying.
  const relayMsg = await firstPromise
  assert.match(relayMsg.content[0].text, /pi_await_result/)
  assert.equal(turn.isRelaying, true)
  turn.onUpdate({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'buffered-text' } })
  assert.equal(turn.events.size, 0)

  // Resuming via pi_await_result flushes buffer and blocks concurrent duplicate awaits.
  const callId1 = toolBlocks[0].block.id
  const callId2 = toolBlocks[1].block.id
  const awaitPromise = turn.awaitRelayedCall(callId1, 500, ac.signal, (finalize) => {
    committed++
    return finalize()
  })
  assert.equal(turn.isRelaying, false)
  assert.equal(turn.events.size, 1)

  const duplicate = await turn.awaitRelayedCall(callId1, 500, ac.signal)
  assert.equal(duplicate.isError, true)
  assert.match(duplicate.content[0].text, /already being awaited/)

  // Delivering tool results resolves both calls and invokes commit once.
  turn.bindPrompt(Promise.resolve({ stopReason: 'end_turn' }))
  const delivered = turn.deliverToolResults(
    new Map([
      [callId1, { content: [{ type: 'text', text: 'slow-done' }] }],
      [callId2, { content: [{ type: 'text', text: 'file-body' }] }],
    ]),
    '',
  )
  assert.equal(delivered.resumed, true)
  assert.equal((await awaitPromise).content[0].text, 'slow-done')
  assert.equal((await secondPromise).content[0].text, 'file-body')
  assert.equal(committed, 1)

  // Re-awaiting an already delivered call reports already delivered.
  const redeliver = await turn.awaitRelayedCall(callId1, 500, ac.signal)
  assert.match(redeliver.content[0].text, /already delivered/)
})

test('pumpStep fails with PROVIDER_ERROR on premature end_turn while relaying, and handles max_tokens continuation + EMPTY_RESPONSE', async () => {
  // Premature end_turn while relaying fails with PROVIDER_ERROR.
  const tRelay = new AcpTurn('t3')
  const ac = new AbortController()
  const p = tRelay.invokeTool('bash', {}, 5, ac.signal)
  const relayStep1 = await collectChunks(
    pumpStep(tRelay, { parkSettleMs: 5, maxContinuations: 0, continuePrompt: async () => ({ stopReason: 'end_turn' }), cancel: () => {} }, undefined),
  )
  assert.equal(relayStep1.at(-1)?.reason.kind, 'tool-calls')
  await p
  assert.equal(tRelay.isRelaying, true)
  tRelay.bindPrompt(Promise.resolve({ stopReason: 'end_turn' }))
  await assert.rejects(
    () =>
      collectChunks(
        pumpStep(tRelay, { parkSettleMs: 5, maxContinuations: 0, continuePrompt: async () => ({ stopReason: 'end_turn' }), cancel: () => {} }, undefined),
      ),
    (err) => err.code === 'PROVIDER_ERROR',
  )

  // max_tokens auto-continuation accumulates usage.
  const tCont = new AcpTurn('t4')
  let continuations = 0
  tCont.onUpdate({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'part1-' } })
  tCont.bindPrompt(Promise.resolve({ stopReason: 'max_tokens', usage: { inputTokens: 10, outputTokens: 5 } }))
  const chunks = await collectChunks(
    pumpStep(
      tCont,
      {
        parkSettleMs: 5,
        maxContinuations: 2,
        continuePrompt: async () => {
          continuations++
          tCont.onUpdate({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'part2' } })
          return { stopReason: 'end_turn', usage: { inputTokens: 20, outputTokens: 7 } }
        },
        cancel: () => {},
      },
      undefined,
    ),
  )
  assert.equal(continuations, 1)
  assert.deepEqual(
    chunks.filter((c) => c.type === 'text-delta').map((c) => c.text),
    ['part1-', 'part2'],
  )
  assert.equal(chunks.find((c) => c.type === 'usage')?.usage.outputTokens, 12)

  // Empty end_turn throws EMPTY_RESPONSE.
  const tEmpty = new AcpTurn('t5')
  tEmpty.bindPrompt(Promise.resolve({ stopReason: 'end_turn' }))
  await assert.rejects(
    () =>
      collectChunks(
        pumpStep(tEmpty, { parkSettleMs: 5, maxContinuations: 0, continuePrompt: async () => ({ stopReason: 'end_turn' }), cancel: () => {} }, undefined),
      ),
    (err) => err.code === 'EMPTY_RESPONSE',
  )
})
