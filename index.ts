import {
  BorderedLoader,
  type ExtensionAPI,
  type ProviderModelConfig,
  type ExtensionContext,
} from '@earendil-works/pi-coding-agent'
import { AntigravityRuntime, type RuntimeHost } from './src/runtime.ts'
import {
  asQuotaDisplay,
  DEFAULT_CONFIG,
  DEFAULT_QUOTA_DISPLAY,
  readQuotaDisplayPreference,
  writeQuotaDisplayPreference,
  type QuotaDisplay,
} from './src/config.ts'
import { spawnAcp, runCommand } from './src/host.ts'
import { streamPi, type StreamRuntime } from './src/pi-stream.ts'
import {
  displayFraction,
  formatQuota,
  formatStatus,
  formatQuotaStatus,
} from './src/format.ts'
import { quotaForModel, type QuotaSnapshot } from './src/quota.ts'
import { abortable } from './src/util.ts'

export default function (
  pi: ExtensionAPI,
  host: Partial<Pick<RuntimeHost, 'runCommand' | 'spawnAcp' | 'quotaNow'>> = {},
) {
  const envQuotaDisplay = asQuotaDisplay(process.env.PI_AGY_QUOTA_DISPLAY)
  const debug = process.env.PI_AGY_DEBUG === '1'
  const config = {
    ...DEFAULT_CONFIG,
    command: process.env.PI_AGY_COMMAND || '',
    home: process.env.PI_AGY_HOME || '',
  }
  let refreshDepth = 0
  let uiEpoch = 0
  let shutDown = false
  let runtime!: AntigravityRuntime
  let activeRuntime: AntigravityRuntime | undefined
  let resetting: Promise<void> | undefined
  const createRuntime = () => {
    const instance: AntigravityRuntime = new AntigravityRuntime({
      config,
      spawnAcp: host.spawnAcp ?? spawnAcp,
      runCommand: host.runCommand ?? runCommand,
      quotaNow: host.quotaNow,
      log: {
        info: () => {},
        warn: debug
          ? (message) => {
              process.stderr.write(`[pi-agy-acp] ${message}\n`)
            }
          : () => {},
      },
      onModelsChanged: () => {
        if (refreshDepth === 0 && !shutDown && activeRuntime === instance)
          register()
      },
    })
    return instance
  }
  runtime = activeRuntime = createRuntime()
  const home = runtime.status().home
  let quotaDisplay: QuotaDisplay =
    envQuotaDisplay ??
    readQuotaDisplayPreference(home) ??
    DEFAULT_QUOTA_DISPLAY
  const waitForActiveRuntime = async (
    signal?: AbortSignal,
  ): Promise<AntigravityRuntime> => {
    while (resetting) await abortable(resetting, signal)
    if (shutDown || !activeRuntime)
      throw new Error('Antigravity ACP runtime is disposed.')
    return activeRuntime
  }
  const streamRuntime: StreamRuntime = {
    async *stream(request) {
      const current = await waitForActiveRuntime(request.signal)
      yield* current.stream(request)
    },
  }
  const models = (
    target: AntigravityRuntime = activeRuntime ?? runtime,
  ): ProviderModelConfig[] => {
    const input = target.catalog.inputModalities()
    return target.catalog.list().map((m) => {
      const efforts = target.catalog.effortsFor(m.id)
      return {
        id: m.id,
        name: m.name,
        input,
        reasoning: efforts.length > 0,
        thinkingLevelMap:
          efforts.length > 0
            ? {
                off: null,
                minimal: null,
                low: efforts.includes('low') ? 'low' : null,
                medium: efforts.includes('medium') ? 'medium' : null,
                high: efforts.includes('high') ? 'high' : null,
                xhigh: efforts.includes('xhigh') ? 'xhigh' : null,
                max: efforts.includes('max') ? 'max' : null,
              }
            : undefined,
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
        contextWindow: target.contextWindowFor(m.id),
        maxTokens: 65536,
      }
    })
  }
  const register = () =>
    pi.registerProvider(config.provider, {
      name: config.displayName,
      api: 'antigravity-acp',
      baseUrl: 'acp://local',
      apiKey: 'local-agy',
      models: models(),
      streamSimple: (model, context, options) =>
        streamPi(streamRuntime, model, context, options),
      refreshModels: async (context) => {
        refreshDepth++
        try {
          let current = activeRuntime
          if (context?.allowNetwork !== false && !context?.signal?.aborted) {
            current = await waitForActiveRuntime(context?.signal)
            await current.warmup({
              force: context?.force,
              signal: context?.signal,
            })
          }
          return models(current ?? activeRuntime ?? runtime)
        } finally {
          refreshDepth--
        }
      },
    })
  register()
  interface PendingSettle {
    runtime: AntigravityRuntime
    ctx: ExtensionContext
    model: ExtensionContext['model']
  }
  let pendingSettle: PendingSettle | undefined
  const warned = new Set<string>()
  const clearStatusDisplay = (ctx?: ExtensionContext) => {
    if (!shutDown && ctx?.hasUI) ctx.ui.setStatus(config.provider, undefined)
  }
  const invalidatePendingUi = () => {
    uiEpoch++
    pendingSettle = undefined
  }
  const updateStatus = (
    ctx: ExtensionContext,
    snapshot?: QuotaSnapshot,
    model = ctx.model,
  ) => {
    if (!shutDown && activeRuntime && ctx.hasUI && model?.provider === config.provider)
      ctx.ui.setStatus(
        config.provider,
        snapshot
          ? formatQuotaStatus(snapshot, model, quotaDisplay)
          : undefined,
      )
  }
  const reset = () => {
    invalidatePendingUi()
    warned.clear()
    activeRuntime = undefined
    if (resetting) return resetting
    const previous = runtime
    resetting = (async () => {
      try {
        await previous.dispose()
        if (shutDown) return
        runtime = activeRuntime = createRuntime()
      } finally {
        resetting = undefined
      }
    })()
    return resetting
  }
  pi.on('session_tree', () => activeRuntime?.resetConversations())
  pi.on('session_compact', () => activeRuntime?.resetConversations())
  pi.on('session_start', async (event, ctx) => {
    invalidatePendingUi()
    clearStatusDisplay(ctx)
    const epoch = uiEpoch
    if (resetting) await resetting.catch(() => {})
    if (shutDown) return
    if (['new', 'resume', 'fork'].includes(event.reason))
      await activeRuntime?.resetConversations()
    if (!shutDown && epoch === uiEpoch)
      updateStatus(ctx, activeRuntime?.quota.peek())
  })
  pi.on('session_shutdown', async (_event, ctx) => {
    invalidatePendingUi()
    clearStatusDisplay(ctx)
    shutDown = true
    activeRuntime = undefined
    if (resetting) await resetting.catch(() => {})
    await runtime.dispose()
  })
  pi.on('cache_warming_decision', (_event, ctx) =>
    ctx.model?.provider === config.provider ? { action: 'stop' } : undefined,
  )
  pi.on('session_before_compact', (event, ctx) =>
    ctx.model?.provider === config.provider &&
    event.reason === 'threshold' &&
    (ctx.model.contextWindow ?? 0) <= 0
      ? { cancel: true }
      : undefined,
  )
  pi.on('model_select', (event, ctx) => {
    clearStatusDisplay(ctx)
    if (
      event.model?.provider === config.provider &&
      pendingSettle &&
      pendingSettle.runtime === activeRuntime
    ) {
      // Advance uiEpoch so in-flight session_start or command updates cannot
      // overwrite the new model, while retargeting the active settled check.
      uiEpoch++
      pendingSettle.ctx = ctx
      pendingSettle.model = event.model
    } else {
      invalidatePendingUi()
    }
    updateStatus(ctx, activeRuntime?.quota.peek(), event.model)
  })
  pi.on('agent_settled', (_event, ctx) => {
    // Pi 1.5.2 AgentSession._emitAgentSettled runs after tools and the run finish.
    activeRuntime?.settleSession(ctx.sessionManager.getSessionId())
    const current = activeRuntime
    if (!current || !ctx.hasUI || ctx.model?.provider !== config.provider) return
    if (pendingSettle?.runtime === current) {
      pendingSettle.ctx = ctx
      pendingSettle.model = ctx.model
      return
    }
    const state: PendingSettle = {
      runtime: current,
      ctx,
      model: ctx.model,
    }
    pendingSettle = state
    void current.quota
      .read(false)
      .then((snapshot) => {
        if (
          shutDown ||
          pendingSettle !== state ||
          state.runtime !== activeRuntime ||
          snapshot.status !== 'ok'
        )
          return
        const targetCtx = state.ctx
        const model = state.model
        if (!targetCtx.hasUI || model?.provider !== config.provider) return
        updateStatus(targetCtx, snapshot, model)
        const quota = quotaForModel(snapshot, model)
        if (!quota || quota.fraction > 0.2) return
        const threshold = quota.fraction <= 0.05 ? 5 : 20
        const groupName = quota.group.name || 'Unnamed model group'
        const windowLabel =
          quota.bucket.window ||
          quota.bucket.name ||
          quota.bucket.id ||
          'quota'
        const key = `${groupName}:${quota.bucket.id}:${windowLabel}:${quota.bucket.resetTime || 'none'}:${threshold}`
        if (warned.has(key)) return
        warned.add(key)
        const percent = Math.round(
          displayFraction(quota.fraction, quotaDisplay) * 100,
        )
        const metric = `${percent}% ${quotaDisplay}`
        targetCtx.ui.notify(
          `Antigravity quota low: ${metric} (${groupName}, ${windowLabel}).`,
          'warning',
        )
      })
      .catch(() => {})
      .finally(() => {
        if (pendingSettle === state) pendingSettle = undefined
      })
  })
  const readQuotaSafe = async (): Promise<QuotaSnapshot> => {
    if (!activeRuntime)
      return {
        status: 'error',
        updatedAt: new Date().toISOString(),
        groups: [],
        error: 'Antigravity ACP runtime is disposed.',
      }
    try {
      return await activeRuntime.readQuota(true)
    } catch (err) {
      return {
        status: 'error',
        updatedAt: new Date().toISOString(),
        groups: [],
        error: err instanceof Error ? err.message : String(err),
      }
    }
  }
  type RefreshOutcome =
    | { status: 'ok'; count: number }
    | { status: 'cancelled' }
    | { status: 'error'; error: string }
  const refreshModelsSafe = async (
    signal?: AbortSignal,
  ): Promise<RefreshOutcome> => {
    const current = activeRuntime
    if (!current) {
      return {
        status: 'error',
        error: 'Antigravity ACP runtime is disposed.',
      }
    }
    try {
      await current.warmup({ force: true, signal })
      return { status: 'ok', count: current.catalog.list().length }
    } catch (err) {
      if (signal?.aborted) return { status: 'cancelled' }
      return {
        status: 'error',
        error: err instanceof Error ? err.message : String(err),
      }
    }
  }
  const withLoader = <T>(
    ctx: ExtensionContext,
    label: string,
    cancelled: T,
    run: (signal?: AbortSignal) => Promise<T>,
  ): Promise<T> =>
    ctx.mode === 'tui' && typeof ctx.ui.custom === 'function'
      ? ctx.ui.custom<T>((tui, theme, _kb, done) => {
          const loader = new BorderedLoader(tui, theme, label)
          loader.onAbort = () => done(cancelled)
          void run(loader.signal).then((result) => {
            if (!loader.signal.aborted) done(result)
          })
          return loader
        })
      : run()
  pi.registerCommand('agy-acp', {
    description: 'Antigravity ACP status, quota, refresh, or reset',
    getArgumentCompletions: (prefix) => {
      const normalized = prefix.trimStart()
      const items = [
        'status',
        'quota',
        'quota used',
        'quota remaining',
        'refresh',
        'reset',
      ]
        .filter((command) => command.startsWith(normalized))
        .map((value) => ({ value, label: value }))
      return items.length > 0 ? items : null
    },
    handler: async (args, ctx) => {
      if (shutDown) return
      const tokens = args.trim().split(/\s+/).filter(Boolean)
      const command = tokens[0] ?? ''
      const requestedDisplay =
        command === 'quota' && tokens.length === 2
          ? asQuotaDisplay(tokens[1])
          : undefined
      if (command === 'refresh' && tokens.length === 1) {
        const outcome = await withLoader<RefreshOutcome>(
          ctx,
          'Refreshing Antigravity models...',
          { status: 'cancelled' },
          refreshModelsSafe,
        )
        if (shutDown) return
        if (outcome.status === 'cancelled') {
          ctx.ui.notify('Model refresh cancelled', 'info')
          return
        }
        if (outcome.status === 'error') {
          ctx.ui.notify(
            `Antigravity model refresh failed: ${outcome.error}`,
            'error',
          )
          return
        }
        ctx.ui.notify(
          `Refreshed Antigravity catalog (${outcome.count} model${outcome.count === 1 ? '' : 's'})`,
          'info',
        )
        return
      }
      if (command === 'reset' && tokens.length === 1) {
        clearStatusDisplay(ctx)
        await reset()
        if (!shutDown) ctx.ui.notify('Antigravity ACP sessions reset', 'info')
        return
      }
      const isStatus =
        (command === '' || command === 'status') && tokens.length <= 1
      const isQuota =
        command === 'quota' &&
        (tokens.length === 1 || requestedDisplay !== undefined)
      if (!isStatus && !isQuota) {
        ctx.ui.notify(
          'Usage: /agy-acp [status|quota [used|remaining]|refresh|reset]',
          'warning',
        )
        return
      }
      if (requestedDisplay !== undefined) {
        quotaDisplay = requestedDisplay
        writeQuotaDisplayPreference(home, quotaDisplay)
      }
      let snapshot: QuotaSnapshot | null = null
      const epoch = uiEpoch
      if (command === 'quota') {
        // readQuotaSafe converts runtime errors into snapshots so loaders always close cleanly.
        snapshot = await withLoader<QuotaSnapshot | null>(
          ctx,
          'Fetching Antigravity quota...',
          null,
          () => readQuotaSafe(),
        )
        if (shutDown) return
        if (snapshot === null) {
          if (epoch === uiEpoch) updateStatus(ctx, activeRuntime?.quota.peek())
          ctx.ui.notify('Quota check cancelled', 'info')
          return
        }
      }
      let notice: { text: string; level: 'info' | 'warning' | 'error' }
      if (snapshot) {
        notice = formatQuota(snapshot, undefined, quotaDisplay)
      } else {
        const current = activeRuntime
        if (!current) {
          ctx.ui.notify('Antigravity ACP runtime is disposed.', 'error')
          return
        }
        notice = formatStatus(
          current.status(
            ctx.model?.provider === config.provider ? ctx.model.id : undefined,
          ),
        )
      }
      if (epoch === uiEpoch)
        updateStatus(ctx, snapshot ?? activeRuntime?.quota.peek())
      ctx.ui.notify(notice.text, notice.level)
    },
  })
}
