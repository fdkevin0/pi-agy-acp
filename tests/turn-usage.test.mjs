import assert from 'node:assert/strict'
import { test } from 'node:test'
import { AcpTurn, classifyAgentRetryNotice, pumpStep, toTokenUsage } from '../src/turn.ts'
import { collectChunks } from './helpers.mjs'

const makeHost = (overrides = {}) => ({
  parkSettleMs: 5,
  maxContinuations: 0,
  continuePrompt: async () => ({ stopReason: 'end_turn' }),
  cancel: () => {},
  ...overrides,
})

test('classifyAgentRetryNotice drops transient agy notices, holds prefixes, and surfaces terminal exhaustion', () => {
  assert.equal(classifyAgentRetryNotice('\n⚠ API error (attempt 1): EOF\n'), 'drop')
  assert.equal(classifyAgentRetryNotice('⚠ API error (attempt '), 'hold')
  assert.equal(
    classifyAgentRetryNotice('There was a problem with the upstream response.\nRetries remaining: 2'), 'drop',
  )
  assert.equal(
    classifyAgentRetryNotice('There was a problem with the upstream response.\nRetries remaining: 0'), 'emit',
  )
  assert.equal(
    classifyAgentRetryNotice('Please keep your reasoning and response shorter.\nRetries remaining: 3'), 'drop',
  )
  assert.equal(
    classifyAgentRetryNotice('The stream was interrupted. Please continue the task you were working on.'), 'drop',
  )
  assert.equal(
    classifyAgentRetryNotice(
      'Model output must contain either output text or tool calls, these cannot both be empty, please try again',
    ),
    'drop',
  )
  assert.equal(
    classifyAgentRetryNotice(
      'Model output error: ' +
        'Model output must contain either output text or tool calls, these cannot both be empty, please try again',
    ),
    'drop',
  )
  assert.equal(classifyAgentRetryNotice('Model output error: '), 'hold')
  assert.equal(classifyAgentRetryNotice('Model output error: Retries remaining: 2'), 'emit')
  assert.equal(classifyAgentRetryNotice('Please keep your reasoning'), 'hold')
  assert.equal(classifyAgentRetryNotice('Here is the solution.'), 'emit')
})

test('toTokenUsage caps prompt buckets proportionally while preserving single-call turns and cumulative output', () => {
  assert.deepEqual(
    toTokenUsage(
      { inputTokens: 1000, outputTokens: 200, cachedReadTokens: 4000, cachedWriteTokens: 500, thoughtTokens: 80 },
      1,
      { contextTokens: 10_000 },
    ),
    {
      inputTokens: 1000, outputTokens: 200, cacheReadTokens: 4000,
      cacheWriteTokens: 500, reasoningTokens: 80, totalTokens: 10_000,
    },
  )
  const scaled = toTokenUsage(
    { inputTokens: 200_000, outputTokens: 4200, cachedReadTokens: 800_000, cachedWriteTokens: 0 },
    5,
    { contextTokens: 100_000 },
  )
  assert.equal(scaled.totalTokens, 100_000)
  assert.equal(scaled.inputTokens, 20_000)
  assert.equal(scaled.cacheReadTokens, 80_000)
  assert.equal(scaled.outputTokens, 4200)

  const fromEstimate = toTokenUsage(
    { inputTokens: 60_000, outputTokens: 300, cachedReadTokens: 40_000 }, 4, { estimatedContextTokens: 50_000 },
  )
  assert.equal(fromEstimate.totalTokens, 50_000)
  assert.equal(fromEstimate.inputTokens + fromEstimate.cacheReadTokens, 50_000)

  const fromAvg = toTokenUsage({ inputTokens: 4000, outputTokens: 500, cachedReadTokens: 4000 }, 4)
  assert.equal(fromAvg.totalTokens, 2500)
  assert.equal(fromAvg.inputTokens + fromAvg.cacheReadTokens, 2000)
  assert.equal(toTokenUsage(undefined), undefined)
})

test('AcpTurn strips leading retry notices and avoids emitting dropped notices', async () => {
  const turn = new AcpTurn('t1')
  turn.onUpdate({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Please keep your reasoning' } })
  turn.onUpdate({
    sessionUpdate: 'agent_message_chunk',
    content: { type: 'text', text: ' and response shorter.\nRetries remaining: 2\nActual answer' },
  })
  turn.bindPrompt(Promise.resolve({ stopReason: 'end_turn' }))

  const chunks = await collectChunks(pumpStep(turn, makeHost(), undefined))
  assert.equal(turn.retryNotices, 1)
  assert.deepEqual(chunks.filter((c) => c.type === 'text').map((c) => c.text), ['Actual answer'])
  assert.equal(chunks.at(-1)?.type, 'finish')
  assert.equal(chunks.at(-1)?.reason.kind, 'stop')
})

test('AcpTurn parks parallel tool calls, supports 1-state relay, commit guard, and duplicate await', async () => {
  const turn = new AcpTurn('t2')
  const ac = new AbortController()
  let committed = 0

  const firstPromise = turn.invokeTool('bash', { cmd: 'slow' }, 10, ac.signal, (finalize) => {
    committed++; return finalize()
  })
  const secondPromise = turn.invokeTool('read', { path: 'a.ts' }, 500, ac.signal)

  const step1 = await collectChunks(pumpStep(turn, makeHost({ parkSettleMs: 10 }), undefined))
  const toolBlocks = step1.filter((c) => c.type === 'tool-call')
  assert.equal(toolBlocks.length, 2)
  assert.equal(step1.at(-1)?.reason.kind, 'tool-calls')

  const relayMsg = await firstPromise
  assert.match(relayMsg.content[0].text, /pi_await_result/)
  assert.equal(turn.isRelaying, true)
  turn.onUpdate({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'buffered-text' } })
  assert.equal(turn.events.peek(), undefined)

  const callId1 = toolBlocks[0].id
  const callId2 = toolBlocks[1].id
  const awaitPromise = turn.awaitRelayedCall(callId1, 500, ac.signal, (finalize) => { committed++; return finalize() })
  assert.equal(turn.isRelaying, false)
  assert.deepEqual(turn.events.peek(), { kind: 'text', text: 'buffered-text' })

  const duplicate = await turn.awaitRelayedCall(callId1, 500, ac.signal)
  assert.equal(duplicate.isError, true)
  assert.match(duplicate.content[0].text, /already being awaited/)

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

  const redeliver = await turn.awaitRelayedCall(callId1, 500, ac.signal)
  assert.match(redeliver.content[0].text, /already delivered/)
})

test('pumpStep fails with PROVIDER_ERROR while relaying, and handles max_tokens + EMPTY_RESPONSE', async () => {
  const tRelay = new AcpTurn('t3')
  const ac = new AbortController()
  const p = tRelay.invokeTool('bash', {}, 5, ac.signal)
  const relayStep1 = await collectChunks(pumpStep(tRelay, makeHost(), undefined))
  assert.equal(relayStep1.at(-1)?.reason.kind, 'tool-calls')
  await p
  assert.equal(tRelay.isRelaying, true)
  tRelay.bindPrompt(Promise.resolve({ stopReason: 'end_turn' }))
  await assert.rejects(
    () => collectChunks(pumpStep(tRelay, makeHost(), undefined)), (err) => err.code === 'PROVIDER_ERROR',
  )

  const tCont = new AcpTurn('t4')
  let continuations = 0
  tCont.onUpdate({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'part1-' } })
  tCont.bindPrompt(Promise.resolve({ stopReason: 'max_tokens', usage: { inputTokens: 10, outputTokens: 5 } }))
  const chunks = await collectChunks(
    pumpStep(
      tCont,
      makeHost({
        maxContinuations: 2,
        continuePrompt: async () => {
          continuations++
          tCont.onUpdate({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'part2' } })
          return { stopReason: 'end_turn', usage: { inputTokens: 20, outputTokens: 7 } }
        },
      }),
      undefined,
    ),
  )
  assert.equal(continuations, 1)
  assert.deepEqual(chunks.filter((c) => c.type === 'text').map((c) => c.text), ['part1-', 'part2'])
  assert.equal(chunks.find((c) => c.type === 'usage')?.usage.outputTokens, 12)

  const tEmpty = new AcpTurn('t5')
  tEmpty.bindPrompt(Promise.resolve({ stopReason: 'end_turn' }))
  await assert.rejects(
    () => collectChunks(pumpStep(tEmpty, makeHost(), undefined)), (err) => err.code === 'EMPTY_RESPONSE',
  )
})

test('AcpTurn counts split retry notice once, guards inter-chunk aborts, skips max_tokens while relaying', async () => {
  const tSplit = new AcpTurn('t-split')
  tSplit.onUpdate({
    sessionUpdate: 'agent_message_chunk',
    content: { type: 'text', text: 'Please keep your reasoning and response shorter.' },
  })
  tSplit.onUpdate({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Retries remaining: 2' } })
  tSplit.onUpdate({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Clean answer' } })
  tSplit.bindPrompt(Promise.resolve({ stopReason: 'end_turn' }))
  const splitChunks = await collectChunks(pumpStep(tSplit, makeHost(), undefined))
  assert.equal(tSplit.retryNotices, 1)
  assert.deepEqual(splitChunks.filter((c) => c.type === 'text').map((c) => c.text), ['Clean answer'])

  // Aborting signal after first chunk cancels immediately without yielding queued text.
  const tAbort = new AcpTurn('t-abort')
  const ac = new AbortController()
  let cancelled = 0
  tAbort.onUpdate({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'first-chunk' } })
  tAbort.onUpdate({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'must-not-emit' } })
  tAbort.bindPrompt(Promise.resolve({ stopReason: 'end_turn' }))
  const gen = pumpStep(tAbort, makeHost({ cancel: () => { cancelled++ } }), ac.signal)
  const first = await gen.next()
  assert.equal(first.value?.type, 'text')
  ac.abort()
  const second = await gen.next()
  assert.equal(second.value?.type, 'finish')
  assert.equal(second.value?.reason.kind, 'aborted')
  const done = await gen.next()
  assert.equal(done.done, true)
  assert.equal(cancelled, 1)

  // max_tokens does not auto-continue while relaying; surfaces PROVIDER_ERROR instead.
  const tRelayMax = new AcpTurn('t-relay-max')
  const relayAc = new AbortController()
  let relayContinuations = 0
  const parked = tRelayMax.invokeTool('bash', {}, 5, relayAc.signal)
  await collectChunks(pumpStep(tRelayMax, makeHost({ maxContinuations: 2 }), undefined))
  await parked
  assert.equal(tRelayMax.isRelaying, true)
  tRelayMax.bindPrompt(Promise.resolve({ stopReason: 'max_tokens' }))
  const relayHost = makeHost({
    maxContinuations: 2,
    continuePrompt: async () => { relayContinuations++; return { stopReason: 'end_turn' } },
  })
  await assert.rejects(
    () => collectChunks(pumpStep(tRelayMax, relayHost, undefined)), (err) => err.code === 'PROVIDER_ERROR',
  )
  assert.equal(relayContinuations, 0)
})
