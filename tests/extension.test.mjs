import assert from 'node:assert/strict'
import { test } from 'node:test'
import registerExtension from '../index.ts'
import { readQuotaDisplayPreference } from '../src/config.ts'
import { FAKE_AGY, isolateEnv, sampleUsageJson, spawnFakeAgy, tempDir } from './helpers.mjs'

function createPiHarness() {
  let provider
  let command
  const listeners = new Map()
  const pi = {
    registerProvider: (name, def) => {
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
    runCommand: async (argv) =>
      argv[1] === '--version'
        ? { code: 0, stdout: '1.5.23\n', stderr: '' }
        : { code: 0, stdout: sampleUsageJson(), stderr: '' },
  })
  t.after(() => harness.emit('session_shutdown', {}, harness.makeCtx()))

  // Cold start launches nothing and starts empty.
  assert.equal(spawns, 0)
  assert.deepEqual(harness.getProvider().models, [])

  // Offline refresh does not spawn.
  assert.deepEqual(await harness.getProvider().refreshModels({ allowNetwork: false }), [])
  assert.equal(spawns, 0)

  // Network refresh probes once; subsequent non-forced refresh hits fresh catalog.json cache.
  const models = await harness.getProvider().refreshModels({})
  assert.equal(spawns, 1)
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
    runCommand: async (argv) =>
      argv[1] === '--version'
        ? { code: 0, stdout: '1.5.23\n', stderr: '' }
        : { code: 0, stdout: sampleUsageJson(), stderr: '' },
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

  await cmd.handler('refresh', ctx)
  assert.match(ctx.notifications.at(-1).text, /Refreshed Antigravity catalog \(11 models\)/)

  await cmd.handler('reset', ctx)
  assert.match(ctx.notifications.at(-1).text, /sessions reset/)
})

test('agent_settled updates status indicator, deduplicates low-quota warnings, and retargets on model_select', async (t) => {
  const home = tempDir(t, 'pi-ext-settle-')
  isolateEnv(t, { PI_AGY_HOME: home, PI_AGY_COMMAND: FAKE_AGY })
  let clock = 100
  const harness = createPiHarness()

  registerExtension(harness.pi, {
    spawnAcp: spawnFakeAgy(),
    quotaNow: () => clock,
    runCommand: async (argv) =>
      argv[1] === '--version'
        ? { code: 0, stdout: '1.5.23\n', stderr: '' }
        : { code: 0, stdout: sampleUsageJson(), stderr: '' },
  })
  t.after(() => harness.emit('session_shutdown', {}, harness.makeCtx()))

  const { promise: statusUpdated, resolve: onStatus } = Promise.withResolvers()
  const ctx = harness.makeCtx()
  const origSetStatus = ctx.ui.setStatus
  ctx.ui.setStatus = (k, v) => {
    origSetStatus(k, v)
    onStatus()
  }
  harness.emit('agent_settled', {}, ctx)
  await statusUpdated

  // Claude bucket is 15% remaining -> 85% used -> warning once.
  assert.equal(ctx.statuses.at(-1).value, 'AGY 85%')
  assert.equal(ctx.notifications.length, 1)
  assert.match(ctx.notifications[0].text, /Antigravity quota low: 85% used/)

  // Second settle within TTL does not duplicate warning.
  harness.emit('agent_settled', {}, ctx)
  await new Promise((r) => setImmediate(r))
  assert.equal(ctx.notifications.length, 1)

  // Switching to another provider hides indicator; switching back to Gemini shows cached AGY 40%.
  harness.emit('model_select', { model: { provider: 'other', id: 'x' } }, ctx)
  assert.equal(ctx.statuses.at(-1).value, undefined)

  harness.emit('model_select', { model: { provider: 'antigravity-acp', id: 'gemini-4-neon' } }, ctx)
  assert.equal(ctx.statuses.at(-1).value, 'AGY 40%')
})
