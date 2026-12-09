import assert from 'node:assert/strict'
import { test } from 'node:test'
import { mkdirSync, utimesSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { ModelCatalog, nearestEffort } from '../src/catalog.ts'
import { formatQuota, formatQuotaStatus, formatStatus } from '../index.ts'
import { createEmailCache, parseUsage, quotaForModel, QuotaReader, readLoggedEmail } from '../src/quota.ts'
import { sampleUsageJson, tempDir } from './helpers.mjs'

test(
  'ModelCatalog cold-starts empty, derives efforts from grouped options and availableModels,' +
    ' and invalidates contextWindows on binary change',
  (t) => {
  const cachePath = join(tempDir(t, 'pi-cat-'), 'catalog.json')
  const cold = new ModelCatalog(cachePath, 'fp-1')
  assert.deepEqual(cold.list(), [])
  assert.equal(cold.isCurrent(), false)
  assert.deepEqual(cold.inputModalities(), ['text', 'image'])

  const changed = cold.observe(
    [
      {
        id: 'model',
        options: [
          {
            group: 'Gemini',
            options: [
              { value: 'gemini-4-neon', name: 'Gemini 4 Neon' },
              { value: 'gemini-pro-orchestrator', name: 'Orchestrator' },
            ],
          },
          { value: 'gpt-oss-120b-medium', name: 'GPT-OSS 120B' },
        ],
      },
      {
        id: 'thought_level',
        options: [{ value: 'low' }, { value: 'high' }, { value: 'xhigh' }],
      },
    ],
    [
      { modelId: 'gemini-4-neon-low' },
      { modelId: 'gemini-4-neon-high-effort' },
      { modelId: 'gemini-4-neon-xhigh' },
      { modelId: 'gemini-pro-orchestrator' },
      { modelId: 'gpt-oss-120b-medium' },
    ],
    { id: 'ultra', name: 'Google AI Ultra' },
  )
  assert.equal(changed, true)
  assert.deepEqual(cold.effortsFor('gemini-4-neon'), ['low', 'high', 'xhigh'])
  assert.deepEqual(cold.effortsFor('gemini-pro-orchestrator'), [])
  assert.equal(cold.supportsEffortSelection('gemini-pro-orchestrator'), false)
  assert.equal(cold.fixedEffort('gpt-oss-120b-medium'), 'medium')
  assert.equal(cold.observeContextWindow('gemini-4-neon', 512_000), true)
  assert.equal(cold.observeImageSupport(false), true)
  assert.deepEqual(cold.inputModalities(), ['text'])

  // Reloading with matching fingerprint keeps cache fresh and preserves contextWindows.
  const warm = new ModelCatalog(cachePath, 'fp-1')
  assert.equal(warm.hasFreshCache(), true)
  assert.equal(warm.contextWindowFor('gemini-4-neon'), 512_000)
  assert.equal(warm.tier()?.name, 'Google AI Ultra')

  // Prototype-property model IDs never collide with Object.prototype before or after load().
  assert.equal(warm.contextWindowFor('toString'), undefined)
  assert.equal(warm.contextWindowFor('constructor'), undefined)
  assert.equal(warm.contextWindowFor('__proto__'), undefined)
  assert.deepEqual(warm.effortsFor('toString'), ['low', 'high', 'xhigh'])
  assert.deepEqual(warm.effortsFor('constructor'), ['low', 'high', 'xhigh'])
  assert.deepEqual(warm.effortsFor('__proto__'), ['low', 'high', 'xhigh'])
  assert.equal(warm.supportsEffortSelection('toString'), true)
  assert.equal(warm.supportsEffortSelection('constructor'), true)
  assert.equal(warm.supportsEffortSelection('__proto__'), true)

  // Reloading with new binary fingerprint drops cached contextWindows while keeping models visible.
  const upgraded = new ModelCatalog(cachePath, 'fp-2')
  assert.equal(upgraded.hasFreshCache(), false)
  assert.equal(upgraded.list().length, 3)
  assert.equal(upgraded.contextWindowFor('gemini-4-neon'), undefined)
  assert.equal(nearestEffort('medium', ['low', 'xhigh']), 'low')
  assert.equal(nearestEffort('max', ['low', 'high', 'xhigh']), 'xhigh')
})

test('parseUsage filters disabled and malformed buckets', () => {
  const groups = parseUsage(
    JSON.stringify({
      command: {
        data: {
          groups: [
            {
              name: 'Gemini Models',
              description: 'Models within this group: Gemini 4 Neon',
              buckets: [
                { id: 'ok', window: '5h', remaining_fraction: 0.75, reset_time: '2099-01-01T00:00:00Z' },
                { id: 'off', window: 'weekly', disabled: true, remaining_fraction: 0 },
                { id: '', window: '5h' },
              ],
            },
          ],
        },
      },
    }),
  )
  assert.equal(groups.length, 1)
  assert.deepEqual(groups[0].buckets.map((b) => b.id), ['ok'])
})

test(
  'QuotaReader enforces monotonic TTL, coalesces concurrent calls, caches errors, and aborts on auth failure',
  async () => {
  let clock = 100
  let calls = 0
  let nextResult = { code: 0, stdout: sampleUsageJson(), stderr: '' }
  const reader = new QuotaReader(
    () => '/bin/agy',
    async () => {
      calls++
      return nextResult
    },
    1000,
    () => clock,
  )
  assert.equal(reader.peek(), undefined)

  const [a, b] = await Promise.all([reader.read(false), reader.read(false)])
  assert.equal(calls, 1)
  assert.equal(a.status, 'ok')
  assert.equal(b.status, 'ok')
  assert.equal(reader.peek()?.status, 'ok')

  // Still fresh within TTL.
  clock = 500
  await reader.read(false)
  assert.equal(calls, 1)

  // Expired -> re-fetches and caches auth failure while preserving stale groups.
  clock = 1200
  nextResult = { code: 1, stdout: '', stderr: 'Authentication required', abortedBy: 'stderr' }
  const failed = await reader.read(false)
  assert.equal(calls, 2)
  assert.equal(failed.status, 'error')
  assert.match(failed.error, /sign-in/)
  assert.equal(failed.groups.length, 2)
  assert.equal(reader.peek(), undefined)

  // Failure respects TTL until force=true.
  await reader.read(false)
  assert.equal(calls, 2)
  await reader.read(true)
  assert.equal(calls, 3)
})

test('readLoggedEmail and createEmailCache scan cli.log, newest rotated logs, and head/tail windows', (t) => {
  const dir = tempDir(t, 'pi-email-')
  const logDir = join(dir, 'log')
  mkdirSync(logDir, { recursive: true })
  const oldLog = join(logDir, 'cli-old.log')
  const newLog = join(logDir, 'acp-server-new.log')
  writeFileSync(oldLog, 'applyAuthResult: email=old@example.com\n')
  writeFileSync(newLog, `OAuth: authenticated successfully as head@example.com\n${'x'.repeat(70_000)}`)
  utimesSync(oldLog, new Date(1000), new Date(1000))
  utimesSync(newLog, new Date(2000), new Date(2000))

  assert.equal(readLoggedEmail([dir]), 'head@example.com')

  let clock = 0
  const cached = createEmailCache(() => clock)
  assert.equal(cached([dir]), 'head@example.com')
  writeFileSync(join(dir, 'cli.log'), 'applyAuthResult: email=newest@example.com\n')
  utimesSync(join(dir, 'cli.log'), new Date(5000), new Date(5000))
  assert.equal(cached([dir]), 'newest@example.com')
})

test('quotaForModel matches explicit groups, generic families, and fails closed on effort-capped ambiguity', () => {
  const snapshot = {
    status: 'ok',
    updatedAt: '2099-01-01T00:00:00Z',
    groups: parseUsage(sampleUsageJson()),
  }
  assert.equal(quotaForModel(snapshot, { id: 'gemini-4-neon' })?.fraction, 0.6)
  assert.equal(quotaForModel(snapshot, { id: 'claude-sonnet-5-5' })?.fraction, 0.15)
  assert.equal(quotaForModel(snapshot, { id: 'gpt-oss-120b-medium' })?.fraction, 0.15)
  assert.equal(quotaForModel(snapshot, { id: 'unknown-model' }), undefined)

  // Effort-capped group omits indicator when model ref has no effort, matches when fixed effort matches.
  const effortSnap = {
    status: 'ok',
    updatedAt: '2099-01-01T00:00:00Z',
    groups: [
      {
        name: 'Gemini 4 Pro (High)',
        description: '',
        buckets: [{ id: 'b1', name: '5h', window: '5h', remainingFraction: 0.4, resetTime: '' }],
      },
    ],
  }
  assert.equal(quotaForModel(effortSnap, { id: 'gemini-4-pro' }), undefined)
  assert.equal(quotaForModel(effortSnap, { id: 'gemini-4-pro-high' })?.fraction, 0.4)

  // Generic family fallback.
  const genericSnap = {
    status: 'ok',
    updatedAt: '2099-01-01T00:00:00Z',
    groups: [
      {
        name: 'Gemini Models',
        description: '',
        buckets: [{ id: 'g1', name: '5h', window: '5h', remainingFraction: 0.5, resetTime: '' }],
      },
    ],
  }
  assert.equal(quotaForModel(genericSnap, { id: 'gemini-4-hydrogen' })?.fraction, 0.5)
})

test(
  'formatQuota, formatQuotaStatus, and formatStatus render modes, untouched rolling resets, and severity levels',
  () => {
  const now = Date.parse('2026-06-01T00:00:00Z')
  const snapshot = {
    status: 'ok',
    updatedAt: '2026-06-01T00:00:00Z',
    account: { email: 'user@example.com', plan: 'Google AI Ultra' },
    groups: [
      {
        name: 'Gemini Models',
        description: 'Models within this group: Gemini 4 Neon',
        buckets: [
          // Untouched 5h window at 100% remaining within ±60s omits countdown.
          { id: 'b5h', name: '5h', window: '5h', remainingFraction: 1, resetTime: '2026-06-01T05:00:30Z' },
          { id: 'bwk', name: 'weekly', window: 'weekly', remainingFraction: 0.18, resetTime: '2026-06-03T02:00:00Z' },
        ],
      },
    ],
  }
  assert.equal(formatQuotaStatus(snapshot, { id: 'gemini-4-neon' }, 'used'), 'AGY 82%')
  assert.equal(formatQuotaStatus(snapshot, { id: 'gemini-4-neon' }, 'remaining'), 'AGY 18%')

  const usedNotice = formatQuota(snapshot, now, 'used')
  assert.equal(usedNotice.level, 'warning')
  assert.match(usedNotice.text, /user@example\.com · Google AI Ultra/)
  assert.match(usedNotice.text, /5h\s+\[░░░░░░░░░░░░\]\s+0%$/m)
  assert.match(usedNotice.text, /weekly\s+\[██████████░░\]\s+82% · resets in 2d 2h/)

  const statusNotice = formatStatus({
    state: 'idle',
    home: '/tmp/home',
    defaultEffort: 'high',
    models: [{ id: 'gemini-4-neon', name: 'Gemini 4 Neon', efforts: ['low', 'high'], contextWindow: 524_288 }],
    efforts: ['low', 'high'],
    liveSessions: 0,
    activeTurns: 0,
  })
  assert.equal(statusNotice.level, 'info')
  assert.match(statusNotice.text, /idle \(lazy/)
  assert.match(statusNotice.text, /gemini-4-neon \(Gemini 4 Neon\) — \[low, high\] · 512K/)
})
