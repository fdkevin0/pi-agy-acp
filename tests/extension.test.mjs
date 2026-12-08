import assert from 'node:assert/strict'
import { test } from 'node:test'
import { initTheme } from '@earendil-works/pi-coding-agent'
import registerExtension from '../index.ts'
import { readQuotaDisplayPreference } from '../src/config.ts'
import { AntigravityRuntime } from '../src/runtime.ts'
import { FAKE_AGY, isolateEnv, sampleUsageJson, spawnFakeAgy, tempDir } from './helpers.mjs'

function fakeRunCommand(options = {}) {
  const versionOut = options.version ?? { code: 0, stdout: '1.5.23\n', stderr: '' }
  const usageOut = options.usage ?? (() => ({ code: 0, stdout: sampleUsageJson(), stderr: '' }))
  return async (argv) => (argv[1] === '--version' ? versionOut : await usageOut(argv))
}

function makeTuiCustom(onLoader) {
  initTheme()
  return (factory) =>
    new Promise((resolve) => {
      let loader
      const done = (result) => {
        loader?.dispose?.()
        resolve(result)
      }
      loader = factory({ requestRender: () => {} }, { fg: (_k, s) => s }, {}, done)
      onLoader?.(loader)
    })
}

function waitForStatusValue(ctx) {
  const { promise, resolve } = Promise.withResolvers()
  const orig = ctx.ui.setStatus
  ctx.ui.setStatus = (k, v) => {
    orig(k, v)
    if (v !== undefined) resolve(v)
  }
  return promise
}

function makeResetGatedRuntimeFactory(gate) {
  let count = 0
  return (runtimeHost) => {
    const rt = new AntigravityRuntime(runtimeHost)
    count++
    if (count === 1) {
      const origDispose = rt.dispose.bind(rt)
      rt.dispose = async () => {
        await gate
        return origDispose()
      }
    }
    return rt
  }
}

function createPiHarness() {
  let provider
  let command
  let registrations = 0
  const listeners = new Map()
  const pi = {
    registerProvider: (name, def) => {
      registrations++
      provider = { name, ...def }
    },
    registerCommand: (name, def) => {
      command = { name, ...def }
    },
    on: (event, fn) => {
      listeners.set(event, fn)
    },
  }
  const makeCtx = (overrides = {}) => {
    const notifications = []
    const statuses = []
    return {
      mode: 'cli',
      hasUI: true,
      model: { provider: 'antigravity-acp', id: 'claude-sonnet-5-5', name: 'Claude Sonnet 5.5', contextWindow: 0 },
      sessionManager: { getSessionId: () => 'pi-sess-1' },
      ui: {
        notify: (text, level) => notifications.push({ text, level }),
        setStatus: (key, value) => statuses.push({ key, value }),
      },
      notifications,
      statuses,
      ...overrides,
    }
  }
  return {
    pi,
    getProvider: () => provider,
    getCommand: () => command,
    getRegistrations: () => registrations,
    emit: (event, payload, ctx) => listeners.get(event)?.(payload, ctx),
    makeCtx,
  }
}

test('extension cold-starts with zero spawns, refreshes catalog, exposes thinkingLevelMap, and guards Pi hooks', async (t) => {
  const home = tempDir(t, 'pi-ext-')
  isolateEnv(t, { PI_AGY_HOME: home, PI_AGY_COMMAND: FAKE_AGY })
  let spawns = 0
  const baseSpawn = spawnFakeAgy()
  const harness = createPiHarness()

  registerExtension(harness.pi, {
    spawnAcp: (argv, cwd) => {
      spawns++
      return baseSpawn(argv, cwd)
    },
    runCommand: fakeRunCommand(),
  })
  t.after(() => harness.emit('session_shutdown', {}, harness.makeCtx()))

  // Cold start launches nothing and starts empty; initial registerProvider ran once.
  assert.equal(spawns, 0)
  assert.equal(harness.getRegistrations(), 1)
  assert.deepEqual(harness.getProvider().models, [])

  // Offline refresh does not spawn.
  assert.deepEqual(await harness.getProvider().refreshModels({ allowNetwork: false }), [])
  assert.equal(spawns, 0)

  // Network refresh probes once; refreshDepth suppresses re-entrant registerProvider during refreshModels.
  const models = await harness.getProvider().refreshModels({})
  assert.equal(spawns, 1)
  assert.equal(harness.getRegistrations(), 1)
  assert.equal(models.length, 11)
  const neon = models.find((m) => m.id === 'gemini-4-neon')
  assert.equal(neon.thinkingLevelMap.xhigh, 'xhigh')
  assert.equal(neon.thinkingLevelMap.max, null)
  const fixed = models.find((m) => m.id === 'gpt-oss-120b-medium')
  assert.equal(fixed.reasoning, false)
  assert.equal(fixed.thinkingLevelMap, undefined)

  await harness.getProvider().refreshModels({})
  assert.equal(spawns, 1)

  // Pi safeguards: cache warming vetoed & threshold auto-compact cancelled when contextWindow === 0.
  const ctx = harness.makeCtx()
  assert.deepEqual(harness.emit('cache_warming_decision', {}, ctx), { action: 'stop' })
  assert.deepEqual(harness.emit('session_before_compact', { reason: 'threshold' }, ctx), { cancel: true })
  assert.equal(
    harness.emit('session_before_compact', { reason: 'threshold' }, harness.makeCtx({ model: { provider: 'openai', id: 'gpt', contextWindow: 0 } })),
    undefined,
  )
})

test('/agy-acp commands handle status, quota display persistence, refresh, reset, completions, and unknown args', async (t) => {
  const home = tempDir(t, 'pi-ext-cmd-')
  isolateEnv(t, { PI_AGY_HOME: home, PI_AGY_COMMAND: FAKE_AGY })
  const harness = createPiHarness()

  registerExtension(harness.pi, {
    spawnAcp: spawnFakeAgy(),
    runCommand: fakeRunCommand(),
  })
  t.after(() => harness.emit('session_shutdown', {}, harness.makeCtx()))

  const cmd = harness.getCommand()
  assert.deepEqual(
    cmd.getArgumentCompletions('quota').map((i) => i.value),
    ['quota', 'quota used', 'quota remaining'],
  )

  const ctx = harness.makeCtx()
  await cmd.handler('bogus', ctx)
  assert.equal(ctx.notifications.at(-1).level, 'warning')
  assert.match(ctx.notifications.at(-1).text, /Usage: \/agy-acp/)

  await cmd.handler('status', ctx)
  assert.match(ctx.notifications.at(-1).text, /Antigravity ACP/)

  await cmd.handler('quota remaining', ctx)
  assert.equal(readQuotaDisplayPreference(home), 'remaining')
  assert.match(ctx.notifications.at(-1).text, /Antigravity Quota/)
  assert.equal(ctx.statuses.at(-1).value, 'AGY 15%')

  // /agy-acp refresh runs outside refreshModels (refreshDepth === 0), so onModelsChanged re-registers provider.
  assert.equal(harness.getRegistrations(), 1)
  await cmd.handler('refresh', ctx)
  assert.equal(harness.getRegistrations(), 2)
  assert.match(ctx.notifications.at(-1).text, /Refreshed Antigravity catalog \(11 models\)/)

  await cmd.handler('reset', ctx)
  assert.match(ctx.notifications.at(-1).text, /sessions reset/)
})

test('agent_settled updates status indicator, deduplicates low-quota warnings, and retargets in-flight across model_select', async (t) => {
  const home = tempDir(t, 'pi-ext-settle-')
  isolateEnv(t, { PI_AGY_HOME: home, PI_AGY_COMMAND: FAKE_AGY })
  let clock = 100
  const { promise: usageGate, resolve: releaseUsage } = Promise.withResolvers()
  const { promise: usageStarted, resolve: onUsageStarted } = Promise.withResolvers()
  const harness = createPiHarness()

  registerExtension(harness.pi, {
    spawnAcp: spawnFakeAgy(),
    quotaNow: () => clock,
    runCommand: fakeRunCommand({
      usage: async () => {
        onUsageStarted()
        await usageGate
        return { code: 0, stdout: sampleUsageJson(), stderr: '' }
      },
    }),
  })
  t.after(() => harness.emit('session_shutdown', {}, harness.makeCtx()))

  // Start agent_settled on Claude, then switch to Gemini WHILE quota.read is still in-flight.
  const ctx = harness.makeCtx()
  harness.emit('agent_settled', {}, ctx)
  await usageStarted

  // Intra-provider model_select retargets the in-flight settle to Gemini (40% used, no low-quota warning).
  const geminiModel = { provider: 'antigravity-acp', id: 'gemini-4-neon', name: 'Gemini 4 Neon', contextWindow: 0 }
  const geminiCtx = harness.makeCtx({ model: geminiModel })
  const geminiDone = waitForStatusValue(geminiCtx)
  harness.emit('model_select', { model: geminiModel }, geminiCtx)
  releaseUsage()
  assert.equal(await geminiDone, 'AGY 40%')
  assert.equal(geminiCtx.notifications.length, 0)
  assert.equal(ctx.notifications.length, 0)
  assert.equal(ctx.statuses.length, 0)
  await new Promise((r) => setImmediate(r))

  // Next settle on Claude (after TTL expires) shows AGY 85% and warns once; duplicate settle within TTL does not repeat.
  clock += 300_000
  const claudeCtx = harness.makeCtx()
  const claudeDone = waitForStatusValue(claudeCtx)
  harness.emit('agent_settled', {}, claudeCtx)
  assert.equal(await claudeDone, 'AGY 85%')
  assert.equal(claudeCtx.notifications.length, 1)
  assert.match(claudeCtx.notifications[0].text, /Antigravity quota low: 85% used/)

  harness.emit('agent_settled', {}, claudeCtx)
  await new Promise((r) => setImmediate(r))
  assert.equal(claudeCtx.notifications.length, 1)

  // Switching to another provider hides indicator; switching back to Gemini shows cached AGY 40%.
  harness.emit('model_select', { model: { provider: 'other', id: 'x' } }, claudeCtx)
  assert.equal(claudeCtx.statuses.at(-1).value, undefined)
  harness.emit('model_select', { model: geminiModel }, claudeCtx)
  assert.equal(claudeCtx.statuses.at(-1).value, 'AGY 40%')
})

test('waitForActiveRuntime queues callers during in-flight /agy-acp reset and TUI BorderedLoader handles cancel/error paths', async (t) => {
  const home = tempDir(t, 'pi-ext-reset-')
  isolateEnv(t, { PI_AGY_HOME: home, PI_AGY_COMMAND: FAKE_AGY })
  const { promise: resetGate, resolve: releaseReset } = Promise.withResolvers()
  const harness = createPiHarness()

  registerExtension(harness.pi, {
    spawnAcp: spawnFakeAgy(),
    runCommand: fakeRunCommand(),
    createRuntime: makeResetGatedRuntimeFactory(resetGate),
  })
  t.after(() => harness.emit('session_shutdown', {}, harness.makeCtx()))
  t.after(() => releaseReset())

  const cmd = harness.getCommand()
  const provider = harness.getProvider()
  const resetCtx = harness.makeCtx()
  const statusCtx = harness.makeCtx()
  const quotaCtx = harness.makeCtx()
  const refreshCtx = harness.makeCtx()
  const startCtx = harness.makeCtx()

  // Launch /agy-acp reset; while disposing runtime #1, queue all waitForActiveRuntime callers.
  const resetP = cmd.handler('reset', resetCtx)
  const settled = []
  const refreshModelsP = provider.refreshModels({}).then((m) => {
    settled.push('refreshModels')
    return m
  })
  const statusP = cmd.handler('status', statusCtx).then(() => settled.push('status'))
  const quotaP = cmd.handler('quota', quotaCtx).then(() => settled.push('quota'))
  const refreshCmdP = cmd.handler('refresh', refreshCtx).then(() => settled.push('refresh'))
  const sessionStartP = harness.emit('session_start', { reason: 'new' }, startCtx).then(() => settled.push('session_start'))
  const stream = provider.streamSimple(
    {
      id: 'gemini-4-argon',
      name: 'Gemini 4 Argon',
      provider: 'antigravity-acp',
      api: 'antigravity-acp',
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
      contextWindow: 0,
      maxTokens: 65536,
    },
    { messages: [{ role: 'user', content: 'queued during reset', timestamp: Date.now() }] },
    { sessionId: 'queued-s1' },
  )
  const streamP = stream.result().then((r) => {
    settled.push('streamSimple')
    return r
  })

  // None of the queued callers complete while reset is still blocked.
  await new Promise((r) => setImmediate(r))
  assert.deepEqual(settled, [])

  // TUI status check during in-flight reset can be cancelled via BorderedLoader Escape.
  const cancelStatusCtx = harness.makeCtx({
    mode: 'tui',
    ui: {
      notify: (text, level) => cancelStatusCtx.notifications.push({ text, level }),
      setStatus: (key, value) => cancelStatusCtx.statuses.push({ key, value }),
      custom: makeTuiCustom((loader) => loader.handleInput('\x1b')),
    },
  })
  await cmd.handler('status', cancelStatusCtx)
  assert.match(cancelStatusCtx.notifications.at(-1).text, /Status check cancelled/)

  releaseReset()
  const [, models, streamMsg] = await Promise.all([
    resetP,
    refreshModelsP,
    streamP,
    statusP,
    quotaP,
    refreshCmdP,
    sessionStartP,
  ])
  assert.equal(models.length, 11)
  assert.equal(streamMsg.stopReason, 'stop')
  assert.match(statusCtx.notifications.at(-1).text, /Antigravity ACP/)
  assert.match(quotaCtx.notifications.at(-1).text, /Antigravity Quota/)
  assert.match(refreshCtx.notifications.at(-1).text, /Refreshed Antigravity catalog/)

  // TUI BorderedLoader cancel and error paths for refresh and quota.
  const tuiCancelCtx = harness.makeCtx({
    mode: 'tui',
    ui: {
      notify: (text, level) => tuiCancelCtx.notifications.push({ text, level }),
      setStatus: (key, value) => tuiCancelCtx.statuses.push({ key, value }),
      custom: makeTuiCustom((loader) => loader.handleInput('\x1b')),
    },
  })
  await cmd.handler('refresh', tuiCancelCtx)
  assert.match(tuiCancelCtx.notifications.at(-1).text, /Model refresh cancelled/)
  await cmd.handler('quota', tuiCancelCtx)
  assert.match(tuiCancelCtx.notifications.at(-1).text, /Quota check cancelled/)

  // Error path via BorderedLoader when agy --version is unsupported or quota throws.
  const errHome = tempDir(t, 'pi-ext-err-')
  isolateEnv(t, { PI_AGY_HOME: errHome, PI_AGY_COMMAND: FAKE_AGY })
  const errHarness = createPiHarness()
  registerExtension(errHarness.pi, {
    spawnAcp: spawnFakeAgy(),
    runCommand: fakeRunCommand({
      version: { code: 0, stdout: '1.5.0\n', stderr: '' },
      usage: async () => {
        throw new Error('quota exploded')
      },
    }),
  })
  t.after(() => errHarness.emit('session_shutdown', {}, errHarness.makeCtx()))

  const errCtx = errHarness.makeCtx({
    mode: 'tui',
    ui: {
      notify: (text, level) => errCtx.notifications.push({ text, level }),
      setStatus: (key, value) => errCtx.statuses.push({ key, value }),
      custom: makeTuiCustom(),
    },
  })
  await errHarness.getCommand().handler('refresh', errCtx)
  assert.equal(errCtx.notifications.at(-1).level, 'error')
  assert.match(errCtx.notifications.at(-1).text, /Antigravity model refresh failed/)

  await errHarness.getCommand().handler('quota', errCtx)
  assert.equal(errCtx.notifications.at(-1).level, 'error')
  assert.match(errCtx.notifications.at(-1).text, /quota exploded/)
})
