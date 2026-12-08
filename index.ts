import { join } from 'node:path'
import {
  BorderedLoader, type ExtensionAPI, type ExtensionContext, type ProviderModelConfig,
} from '@earendil-works/pi-coding-agent'
import { runCommand, spawnAcp } from './src/host.ts'
import { streamPi, type StreamRuntime } from './src/pi-stream.ts'
import {
  clampFraction, EXPLICIT_MEMBERS_PREFIX, quotaForModel,
  type AccountInfo, type QuotaBucket, type QuotaModelRef, type QuotaSnapshot,
} from './src/quota.ts'
import { AntigravityRuntime, type RuntimeHost, type RuntimeStatus } from './src/runtime.ts'
import {
  abortable, asQuotaDisplay, DEFAULT_CONFIG, DEFAULT_QUOTA_DISPLAY, EFFORTS,
  readJson, writeJson, type QuotaDisplay,
} from './src/util.ts'

const SUBCOMMANDS = ['status', 'quota', 'quota used', 'quota remaining', 'refresh', 'reset']
const UNIT_SECS: Record<string, number> = { m: 60, h: 3600, d: 86400, w: 604800 }

export interface FormattedNotice { text: string; level: 'info' | 'warning' | 'error' }
export const bucketLabel = (b: QuotaBucket): string => b.window || b.name || b.id || 'quota'
export const displayFraction = (remaining: number, display: QuotaDisplay = 'used'): number =>
  display === 'used' ? 1 - remaining : remaining
const formatAccount = (a?: AccountInfo): string => [a?.email, a?.plan].filter(Boolean).join(' · ')

export function formatQuotaStatus(
  snapshot: QuotaSnapshot, model?: QuotaModelRef, display: QuotaDisplay = 'used',
): string | undefined {
  const quota = quotaForModel(snapshot, model)
  return quota ? `AGY ${Math.round(displayFraction(quota.fraction, display) * 100)}%` : undefined
}

export function readQuotaDisplayPreference(home: string): QuotaDisplay | undefined {
  const value = readJson(join(home, 'settings.json')).quotaDisplay
  return typeof value === 'string' ? asQuotaDisplay(value) : undefined
}

export function writeQuotaDisplayPreference(home: string, quotaDisplay: QuotaDisplay): void {
  const path = join(home, 'settings.json')
  try { writeJson(path, { ...readJson(path), quotaDisplay }) } catch { /* Best-effort preference persistence. */ }
}

function isUntouchedRollingReset(bucket: QuotaBucket, fraction: number | undefined, now: number): boolean {
  if (fraction === undefined || fraction < 1) return false
  const resetMs = Date.parse(bucket.resetTime)
  if (!Number.isFinite(resetMs)) return false
  const norm = bucket.window.trim().toLowerCase(), m = /^(\d+)([mhdw])$/.exec(norm)
  const secs = norm === 'daily' ? 86400 : norm === 'weekly' ? 604800
    : m && Number(m[1]) > 0 ? Number(m[1]) * UNIT_SECS[m[2]!]! : undefined
  return secs !== undefined && Math.abs((resetMs - now) / 1000 - secs) <= 60
}

function resetCountdown(resetTime: string, now: number): string {
  const reset = Date.parse(resetTime)
  if (!Number.isFinite(reset)) return 'reset time unavailable'
  if (reset <= now) return 'resetting soon'
  const mins = Math.floor((reset - now) / 60_000), hrs = Math.floor(mins / 60)
  if (mins === 0) return 'resets in <1m'
  if (hrs >= 24) return `resets in ${Math.floor(hrs / 24)}d ${hrs % 24}h`
  return hrs > 0 ? `resets in ${hrs}h ${mins % 60}m` : `resets in ${mins}m`
}

export function formatQuota(
  snapshot: QuotaSnapshot, now = Date.now(), display: QuotaDisplay = 'used',
): FormattedNotice {
  const lines = [`Antigravity Quota${snapshot.status === 'error' && snapshot.groups.length > 0 ? ' (stale)' : ''}`]
  const account = formatAccount(snapshot.account)
  if (account) lines.push(`  Account:  ${account}`)
  let level: FormattedNotice['level'] = snapshot.status === 'error' ? 'error' : 'info'
  if (snapshot.status === 'error') lines.push(`✖ Error: ${snapshot.error || 'Quota request failed.'}`)
  else if (snapshot.groups.length === 0) lines.push('No quota data available.')
  for (const group of snapshot.groups) {
    lines.push('', `  ${group.name || 'Unnamed model group'}`)
    const desc = group.description.replace(EXPLICIT_MEMBERS_PREFIX, '').trim()
    if (desc) lines.push(`    ${desc}`)
    if (group.buckets.length === 0) lines.push('    No quota windows available.')
    for (const bucket of group.buckets) {
      const fraction = clampFraction(bucket.remainingFraction)
      const shown = fraction === undefined ? undefined : displayFraction(fraction, display)
      const filled = shown === undefined ? 0 : Math.round(shown * 12)
      const bar = '█'.repeat(filled) + '░'.repeat(12 - filled)
      const pct = shown === undefined ? 'n/a' : `${Math.round(shown * 100)}%`
      const reset = bucket.resetTime && !isUntouchedRollingReset(bucket, fraction, now)
        ? ` · ${resetCountdown(bucket.resetTime, now)}` : ''
      lines.push(`    ${bucketLabel(bucket).padEnd(7)} [${bar}] ${pct.padStart(4)}${reset}`)
      if (fraction !== undefined) {
        if (fraction <= 0.05) level = 'error'
        else if (fraction <= 0.2 && level !== 'error') level = 'warning'
      }
    }
  }
  return { text: lines.join('\n'), level }
}

export function formatStatus(status: RuntimeStatus): FormattedNotice {
  const badges = {
    ready: '● ready', idle: '○ idle (lazy — starts on first turn)', starting: '◐ starting', error: '✖ error',
  }
  const binary = status.binary
    ? `${status.version || 'unknown version'} (${status.binary})`
    : 'not probed yet (lazy init on first turn)'
  const account = formatAccount(status.account)
  const ctxLabel = status.contextWindow ? `${Math.round(status.contextWindow / 1024)}K tokens` : 'dynamic (unprobed)'
  const effortList = status.efforts.length ? ` (${status.efforts.join(', ')})` : ''
  const lines = [
    `Antigravity ACP · ${badges[status.state]}`,
    `  Binary:   ${binary}`,
    `  Home:     ${status.home}`,
    ...(account ? [`  Account:  ${account}`] : []),
    `  Sessions: ${status.liveSessions} live · ${status.activeTurns} active turn(s)`,
    `  Context:  ${ctxLabel} · default effort: ${status.defaultEffort}${effortList}`,
    '  Models:',
    ...(status.models.length === 0 ? ['    No models available.'] : status.models.map((m) => {
      const efforts = m.efforts.length
        ? `[${m.efforts.join(', ')}]`
        : m.fixedEffort ? `[${m.fixedEffort}] (fixed)` : 'no effort selector'
      return `    ${m.id} (${m.name}) — ${efforts}${m.contextWindow ? ` · ${Math.round(m.contextWindow / 1024)}K` : ''}`
    })),
  ]
  if (status.lastTurn) {
    const t = status.lastTurn
    const dur = t.durationMs < 1000 ? `${Math.round(t.durationMs)}ms` : `${(t.durationMs / 1000).toFixed(1)}s`
    const retries = t.retryNotices > 0 ? ` · ${t.retryNotices} retries` : ''
    lines.push(`  Last turn: ${t.model} · effort: ${t.effort} · ${t.outcome} · ${dur}${retries}`)
  }
  if (status.error) lines.push(`✖ Error: ${status.error}`)
  const level = status.state === 'error' ? 'error' : status.lastTurn?.outcome === 'error' ? 'warning' : 'info'
  return { text: lines.join('\n'), level }
}

export default function (
  pi: ExtensionAPI,
  host: Partial<Pick<RuntimeHost, 'runCommand' | 'spawnAcp' | 'quotaNow'>> & {
    createRuntime?: (runtimeHost: RuntimeHost) => AntigravityRuntime
  } = {},
) {
  const debug = process.env.PI_AGY_DEBUG === '1'
  const config = { ...DEFAULT_CONFIG, command: process.env.PI_AGY_COMMAND || '', home: process.env.PI_AGY_HOME || '' }
  let refreshDepth = 0, uiEpoch = 0, disposed = false
  let resetting: Promise<void> | undefined
  let runtime!: AntigravityRuntime
  const activeRuntime = () => (!disposed && !resetting ? runtime : undefined)

  const createRuntime = (): AntigravityRuntime => {
    let instance!: AntigravityRuntime
    const runtimeHost: RuntimeHost = {
      config, spawnAcp: host.spawnAcp ?? spawnAcp, runCommand: host.runCommand ?? runCommand, quotaNow: host.quotaNow,
      log: { info: () => {}, warn: debug ? (msg) => void process.stderr.write(`[pi-agy-acp] ${msg}\n`) : () => {} },
      onModelsChanged: () => { if (refreshDepth === 0 && activeRuntime() === instance) register() },
    }
    return (instance = host.createRuntime ? host.createRuntime(runtimeHost) : new AntigravityRuntime(runtimeHost))
  }

  runtime = createRuntime()
  const home = runtime.status().home
  let quotaDisplay: QuotaDisplay =
    asQuotaDisplay(process.env.PI_AGY_QUOTA_DISPLAY) ?? readQuotaDisplayPreference(home) ?? DEFAULT_QUOTA_DISPLAY

  const waitForActiveRuntime = async (signal?: AbortSignal): Promise<AntigravityRuntime> => {
    while (resetting) await abortable(resetting, signal)
    if (disposed) throw new Error('Antigravity ACP runtime is disposed.')
    return runtime
  }

  const streamRuntime: StreamRuntime = {
    async *stream(req) { yield* (await waitForActiveRuntime(req.signal)).stream(req) },
  }

  const models = (target = activeRuntime()): ProviderModelConfig[] => {
    if (!target) return []
    const input = target.catalog.inputModalities()
    return target.catalog.list().map((m) => {
      const efforts = target.catalog.effortsFor(m.id)
      const map = Object.fromEntries(EFFORTS.map((e) => [e, efforts.includes(e) ? e : null])) as Record<
        (typeof EFFORTS)[number], (typeof EFFORTS)[number] | null
      >
      return {
        id: m.id, name: m.name, input, reasoning: efforts.length > 0,
        thinkingLevelMap: efforts.length > 0 ? { off: null, minimal: null, ...map } : undefined,
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
        contextWindow: target.contextWindowFor(m.id), maxTokens: 65536,
      }
    })
  }

  const register = () => pi.registerProvider(config.provider, {
    name: config.displayName, api: 'antigravity-acp', baseUrl: 'acp://local', apiKey: 'local-agy', models: models(),
    streamSimple: (model, context, options) => streamPi(streamRuntime, model, context, options),
    refreshModels: async (context) => {
      refreshDepth++
      try {
        let current = activeRuntime()
        if (context?.allowNetwork !== false && !context?.signal?.aborted) {
          current = await waitForActiveRuntime(context?.signal)
          await current.warmup({ force: context?.force, signal: context?.signal })
        }
        return models(current)
      } finally { refreshDepth-- }
    },
  })
  register()

  let pendingSettle:
    | { runtime: AntigravityRuntime; ctx: ExtensionContext; model: ExtensionContext['model'] }
    | undefined
  const warned = new Set<string>()
  const clearStatus = (ctx?: ExtensionContext) => {
    if (!disposed && ctx?.hasUI) ctx.ui.setStatus(config.provider, undefined)
  }
  const invalidatePendingUi = () => { uiEpoch++; pendingSettle = undefined }
  const updateStatus = (ctx: ExtensionContext, snapshot?: QuotaSnapshot, model = ctx.model) => {
    if (activeRuntime() && ctx.hasUI && model?.provider === config.provider)
      ctx.ui.setStatus(config.provider, snapshot ? formatQuotaStatus(snapshot, model, quotaDisplay) : undefined)
  }

  const reset = (): Promise<void> => {
    invalidatePendingUi()
    warned.clear()
    if (disposed) return Promise.resolve()
    return (resetting ??= (async () => {
      try { await runtime.dispose() }
      finally { if (!disposed) runtime = createRuntime(); resetting = undefined }
    })())
  }

  pi.on('session_tree', () => activeRuntime()?.resetConversations())
  pi.on('session_compact', () => activeRuntime()?.resetConversations())
  pi.on('session_start', async (event, ctx) => {
    invalidatePendingUi(); clearStatus(ctx)
    const epoch = uiEpoch
    let current: AntigravityRuntime
    try { current = await waitForActiveRuntime() } catch { return }
    if (['new', 'resume', 'fork'].includes(event.reason)) await current.resetConversations()
    if (activeRuntime() === current && epoch === uiEpoch) updateStatus(ctx, current.quota.peek())
  })
  pi.on('session_shutdown', async (_event, ctx) => {
    invalidatePendingUi(); clearStatus(ctx); disposed = true
    if (resetting) await resetting.catch(() => {})
    else await runtime.dispose()
  })
  pi.on('cache_warming_decision', (_event, ctx) =>
    ctx.model?.provider === config.provider ? { action: 'stop' } : undefined)
  pi.on('session_before_compact', (event, ctx) =>
    ctx.model?.provider === config.provider && event.reason === 'threshold' && (ctx.model.contextWindow ?? 0) <= 0
      ? { cancel: true } : undefined)
  pi.on('model_select', (event, ctx) => {
    clearStatus(ctx)
    const current = activeRuntime()
    if (event.model?.provider === config.provider && pendingSettle && pendingSettle.runtime === current) {
      uiEpoch++; pendingSettle.ctx = ctx; pendingSettle.model = event.model
    } else { invalidatePendingUi() }
    updateStatus(ctx, current?.quota.peek(), event.model)
  })
  pi.on('agent_settled', (_event, ctx) => {
    const current = activeRuntime()
    if (!current) return
    current.settleConversation(ctx.sessionManager.getSessionId())
    if (!ctx.hasUI || ctx.model?.provider !== config.provider) return
    if (pendingSettle?.runtime === current) { pendingSettle.ctx = ctx; pendingSettle.model = ctx.model; return }
    const settle = { runtime: current, ctx, model: ctx.model }
    pendingSettle = settle
    void current.quota.read(false).then((snapshot) => {
      if (pendingSettle !== settle || activeRuntime() !== settle.runtime || snapshot.status !== 'ok') return
      const { ctx: targetCtx, model } = settle
      if (!targetCtx.hasUI || model?.provider !== config.provider) return
      updateStatus(targetCtx, snapshot, model)
      const quota = quotaForModel(snapshot, model)
      if (!quota || quota.fraction > 0.2) return
      const groupName = quota.group.name || 'Unnamed model group', windowLabel = bucketLabel(quota.bucket)
      const resetKey = quota.bucket.resetTime || 'none'
      const key = `${groupName}:${quota.bucket.id}:${windowLabel}:${resetKey}:${quota.fraction <= 0.05 ? 5 : 20}`
      if (warned.has(key)) return
      warned.add(key)
      const pct = Math.round(displayFraction(quota.fraction, quotaDisplay) * 100)
      targetCtx.ui.notify(
        `Antigravity quota low: ${pct}% ${quotaDisplay} (${groupName}, ${windowLabel}).`, 'warning',
      )
    }).catch(() => {}).finally(() => { if (pendingSettle === settle) pendingSettle = undefined })
  })

  type ActionResult<T> = { status: 'ok'; value: T } | { status: 'cancelled' } | { status: 'error'; error: string }
  const runWithLoader = <T>(
    ctx: ExtensionContext, label: string, fn: (rt: AntigravityRuntime, signal?: AbortSignal) => Promise<T>,
  ): Promise<ActionResult<T>> => {
    const exec = async (signal?: AbortSignal): Promise<ActionResult<T>> => {
      try { return { status: 'ok', value: await fn(activeRuntime() ?? (await waitForActiveRuntime(signal)), signal) } }
      catch (err) {
        return signal?.aborted
          ? { status: 'cancelled' }
          : { status: 'error', error: err instanceof Error ? err.message : String(err) }
      }
    }
    return ctx.mode === 'tui' && typeof ctx.ui.custom === 'function'
      ? ctx.ui.custom<ActionResult<T>>((tui, theme, _kb, done) => {
          const loader = new BorderedLoader(tui, theme, label)
          loader.onAbort = () => done({ status: 'cancelled' })
          void exec(loader.signal).then((r) => { if (!loader.signal.aborted) done(r) })
          return loader
        })
      : exec()
  }

  pi.registerCommand('agy-acp', {
    description: 'Antigravity ACP status, quota, refresh, or reset',
    getArgumentCompletions: (prefix) => {
      const items = SUBCOMMANDS
        .filter((c) => c.startsWith(prefix.trimStart())).map((value) => ({ value, label: value }))
      return items.length > 0 ? items : null
    },
    handler: async (args, ctx) => {
      if (disposed) return
      const tokens = args.trim().split(/\s+/).filter(Boolean), cmd = tokens[0] ?? '', epoch = uiEpoch
      const requestedDisplay = cmd === 'quota' && tokens.length === 2 ? asQuotaDisplay(tokens[1]) : undefined

      if (cmd === 'refresh' && tokens.length === 1) {
        const res = await runWithLoader(ctx, 'Refreshing Antigravity models...', async (rt, sig) => {
          await rt.warmup({ force: true, signal: sig }); return rt.catalog.list().length
        })
        if (disposed) return
        if (res.status === 'cancelled') return void ctx.ui.notify('Model refresh cancelled', 'info')
        if (res.status === 'error') return void ctx.ui.notify(`Antigravity model refresh failed: ${res.error}`, 'error')
        return void ctx.ui.notify(
          `Refreshed Antigravity catalog (${res.value} model${res.value === 1 ? '' : 's'})`, 'info',
        )
      }
      if (cmd === 'reset' && tokens.length === 1) {
        clearStatus(ctx); await reset()
        if (!disposed) ctx.ui.notify('Antigravity ACP sessions reset', 'info')
        return
      }
      if (cmd === 'quota' && (tokens.length === 1 || requestedDisplay !== undefined)) {
        if (requestedDisplay) { quotaDisplay = requestedDisplay; writeQuotaDisplayPreference(home, quotaDisplay) }
        const res = await runWithLoader(ctx, 'Fetching Antigravity quota...', (rt) => rt.readQuota(true))
        if (disposed) return
        if (res.status === 'cancelled') {
          if (epoch === uiEpoch) updateStatus(ctx, activeRuntime()?.quota.peek())
          return void ctx.ui.notify('Quota check cancelled', 'info')
        }
        const snapshot: QuotaSnapshot = res.status === 'ok'
          ? res.value : { status: 'error', updatedAt: new Date().toISOString(), groups: [], error: res.error }
        if (epoch === uiEpoch) updateStatus(ctx, snapshot)
        const notice = formatQuota(snapshot, undefined, quotaDisplay)
        return void ctx.ui.notify(notice.text, notice.level)
      }
      if ((cmd === '' || cmd === 'status') && tokens.length <= 1) {
        let current = activeRuntime()
        if (!current) {
          const res = await runWithLoader(ctx, 'Waiting for Antigravity reset...', async (rt) => rt)
          if (disposed) return
          if (res.status === 'cancelled') return void ctx.ui.notify('Status check cancelled', 'info')
          if (res.status === 'error') return void ctx.ui.notify(res.error, 'error')
          current = res.value
        }
        const notice = formatStatus(current.status(ctx.model?.provider === config.provider ? ctx.model.id : undefined))
        if (epoch === uiEpoch) updateStatus(ctx, activeRuntime()?.quota.peek())
        return void ctx.ui.notify(notice.text, notice.level)
      }
      ctx.ui.notify('Usage: /agy-acp [status|quota [used|remaining]|refresh|reset]', 'warning')
    },
  })
}
