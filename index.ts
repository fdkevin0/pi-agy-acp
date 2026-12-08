import {
  BorderedLoader,
  type ExtensionAPI,
  type ExtensionContext,
  type ProviderModelConfig,
} from '@earendil-works/pi-coding-agent'
import {
  asQuotaDisplay,
  DEFAULT_CONFIG,
  DEFAULT_QUOTA_DISPLAY,
  EFFORTS,
  readQuotaDisplayPreference,
  writeQuotaDisplayPreference,
  type QuotaDisplay,
} from './src/config.ts'
import {
  bucketLabel,
  displayFraction,
  formatQuota,
  formatQuotaStatus,
  formatStatus,
} from './src/format.ts'
import { runCommand, spawnAcp } from './src/host.ts'
import { streamPi, type StreamRuntime } from './src/pi-stream.ts'
import type { QuotaSnapshot } from './src/quota.ts'
import { quotaForModel } from './src/quota-match.ts'
import { AntigravityRuntime, type RuntimeHost } from './src/runtime.ts'
import { abortable, deferred } from './src/util.ts'

const SUBCOMMANDS = ['status', 'quota', 'quota used', 'quota remaining', 'refresh', 'reset']

export default function (
  pi: ExtensionAPI,
  host: Partial<Pick<RuntimeHost, 'runCommand' | 'spawnAcp' | 'quotaNow'>> & {
    createRuntime?: (runtimeHost: RuntimeHost) => AntigravityRuntime
  } = {},
) {
  const debug = process.env.PI_AGY_DEBUG === '1'
  const config = {
    ...DEFAULT_CONFIG,
    command: process.env.PI_AGY_COMMAND || '',
    home: process.env.PI_AGY_HOME || '',
  }
  type RuntimeState =
    | { kind: 'active'; runtime: AntigravityRuntime }
    | { kind: 'resetting'; promise: Promise<void>; previous: AntigravityRuntime }
    | { kind: 'disposed' }

  let refreshDepth = 0
  let uiEpoch = 0
  let state!: RuntimeState
  const currentState = (): RuntimeState => state
  const activeRuntime = () => (state.kind === 'active' ? state.runtime : undefined)

  const createRuntime = (): AntigravityRuntime => {
    let instance!: AntigravityRuntime
    const runtimeHost: RuntimeHost = {
      config,
      spawnAcp: host.spawnAcp ?? spawnAcp,
      runCommand: host.runCommand ?? runCommand,
      quotaNow: host.quotaNow,
      log: {
        info: () => {},
        warn: debug ? (msg) => void process.stderr.write(`[pi-agy-acp] ${msg}\n`) : () => {},
      },
      onModelsChanged: () => {
        if (refreshDepth === 0 && activeRuntime() === instance) register()
      },
    }
    instance = host.createRuntime ? host.createRuntime(runtimeHost) : new AntigravityRuntime(runtimeHost)
    return instance
  }

  const initialRuntime = createRuntime()
  state = { kind: 'active', runtime: initialRuntime }
  const home = initialRuntime.status().home
  let quotaDisplay: QuotaDisplay =
    asQuotaDisplay(process.env.PI_AGY_QUOTA_DISPLAY) ??
    readQuotaDisplayPreference(home) ??
    DEFAULT_QUOTA_DISPLAY

  const waitForActiveRuntime = async (signal?: AbortSignal): Promise<AntigravityRuntime> => {
    for (;;) {
      const cur = currentState()
      if (cur.kind === 'active') return cur.runtime
      if (cur.kind === 'disposed') throw new Error('Antigravity ACP runtime is disposed.')
      await abortable(cur.promise, signal)
    }
  }

  const streamRuntime: StreamRuntime = {
    async *stream(request) {
      yield* (await waitForActiveRuntime(request.signal)).stream(request)
    },
  }

  const models = (target = activeRuntime()): ProviderModelConfig[] => {
    if (!target) return []
    const input = target.catalog.inputModalities()
    return target.catalog.list().map((m) => {
      const efforts = target.catalog.effortsFor(m.id)
      const map = Object.fromEntries(EFFORTS.map((e) => [e, efforts.includes(e) ? e : null])) as Record<
        (typeof EFFORTS)[number],
        (typeof EFFORTS)[number] | null
      >
      return {
        id: m.id,
        name: m.name,
        input,
        reasoning: efforts.length > 0,
        thinkingLevelMap: efforts.length > 0 ? { off: null, minimal: null, ...map } : undefined,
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
        } finally {
          refreshDepth--
        }
      },
    })
  register()

  let pendingSettle:
    | { runtime: AntigravityRuntime; ctx: ExtensionContext; model: ExtensionContext['model'] }
    | undefined
  const warned = new Set<string>()

  const clearStatus = (ctx?: ExtensionContext) => {
    if (currentState().kind !== 'disposed' && ctx?.hasUI)
      ctx.ui.setStatus(config.provider, undefined)
  }
  const invalidatePendingUi = () => {
    uiEpoch++
    pendingSettle = undefined
  }
  const updateStatus = (ctx: ExtensionContext, snapshot?: QuotaSnapshot, model = ctx.model) => {
    if (currentState().kind === 'active' && ctx.hasUI && model?.provider === config.provider) {
      ctx.ui.setStatus(
        config.provider,
        snapshot ? formatQuotaStatus(snapshot, model, quotaDisplay) : undefined,
      )
    }
  }

  const reset = (): Promise<void> => {
    invalidatePendingUi()
    warned.clear()
    const cur = currentState()
    if (cur.kind === 'disposed') return Promise.resolve()
    if (cur.kind === 'resetting') return cur.promise
    const done = deferred<void>()
    state = { kind: 'resetting', promise: done.promise, previous: cur.runtime }
    const finish = () => {
      const latest = currentState()
      if (latest.kind === 'resetting' && latest.promise === done.promise)
        state = { kind: 'active', runtime: createRuntime() }
    }
    void Promise.resolve()
      .then(() => cur.runtime.dispose())
      .then(
        () => {
          finish()
          done.resolve()
        },
        (error) => {
          finish()
          done.reject(error instanceof Error ? error : new Error(String(error)))
        },
      )
    return done.promise
  }

  pi.on('session_tree', () => activeRuntime()?.resetConversations())
  pi.on('session_compact', () => activeRuntime()?.resetConversations())
  pi.on('session_start', async (event, ctx) => {
    invalidatePendingUi()
    clearStatus(ctx)
    const epoch = uiEpoch
    let current: AntigravityRuntime
    try {
      current = await waitForActiveRuntime()
    } catch {
      return
    }
    if (['new', 'resume', 'fork'].includes(event.reason)) await current.resetConversations()
    if (activeRuntime() === current && epoch === uiEpoch) updateStatus(ctx, current.quota.peek())
  })
  pi.on('session_shutdown', async (_event, ctx) => {
    invalidatePendingUi()
    clearStatus(ctx)
    const previous = currentState()
    state = { kind: 'disposed' }
    if (previous.kind === 'resetting') await previous.promise.catch(() => {})
    else if (previous.kind === 'active') await previous.runtime.dispose()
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
    clearStatus(ctx)
    const current = activeRuntime()
    if (event.model?.provider === config.provider && pendingSettle && pendingSettle.runtime === current) {
      uiEpoch++
      pendingSettle.ctx = ctx
      pendingSettle.model = event.model
    } else {
      invalidatePendingUi()
    }
    updateStatus(ctx, current?.quota.peek(), event.model)
  })
  pi.on('agent_settled', (_event, ctx) => {
    const current = activeRuntime()
    if (!current) return
    current.settleConversation(ctx.sessionManager.getSessionId())
    if (!ctx.hasUI || ctx.model?.provider !== config.provider) return
    if (pendingSettle?.runtime === current) {
      pendingSettle.ctx = ctx
      pendingSettle.model = ctx.model
      return
    }
    const settle = { runtime: current, ctx, model: ctx.model }
    pendingSettle = settle
    void current.quota
      .read(false)
      .then((snapshot) => {
        if (pendingSettle !== settle || activeRuntime() !== settle.runtime || snapshot.status !== 'ok')
          return
        const { ctx: targetCtx, model } = settle
        if (!targetCtx.hasUI || model?.provider !== config.provider) return
        updateStatus(targetCtx, snapshot, model)
        const quota = quotaForModel(snapshot, model)
        if (!quota || quota.fraction > 0.2) return
        const threshold = quota.fraction <= 0.05 ? 5 : 20
        const groupName = quota.group.name || 'Unnamed model group'
        const windowLabel = bucketLabel(quota.bucket)
        const key = `${groupName}:${quota.bucket.id}:${windowLabel}:${quota.bucket.resetTime || 'none'}:${threshold}`
        if (warned.has(key)) return
        warned.add(key)
        const percent = Math.round(displayFraction(quota.fraction, quotaDisplay) * 100)
        targetCtx.ui.notify(
          `Antigravity quota low: ${percent}% ${quotaDisplay} (${groupName}, ${windowLabel}).`,
          'warning',
        )
      })
      .catch(() => {})
      .finally(() => {
        if (pendingSettle === settle) pendingSettle = undefined
      })
  })

  type ActionResult<T> =
    | { status: 'ok'; value: T }
    | { status: 'cancelled' }
    | { status: 'error'; error: string }

  const runWithLoader = <T>(
    ctx: ExtensionContext,
    label: string,
    fn: (runtime: AntigravityRuntime, signal?: AbortSignal) => Promise<T>,
  ): Promise<ActionResult<T>> => {
    const exec = async (signal?: AbortSignal): Promise<ActionResult<T>> => {
      try {
        const runtime = activeRuntime() ?? (await waitForActiveRuntime(signal))
        return { status: 'ok', value: await fn(runtime, signal) }
      } catch (err) {
        if (signal?.aborted) return { status: 'cancelled' }
        return { status: 'error', error: err instanceof Error ? err.message : String(err) }
      }
    }
    return ctx.mode === 'tui' && typeof ctx.ui.custom === 'function'
      ? ctx.ui.custom<ActionResult<T>>((tui, theme, _kb, done) => {
          const loader = new BorderedLoader(tui, theme, label)
          loader.onAbort = () => done({ status: 'cancelled' })
          void exec(loader.signal).then((r) => {
            if (!loader.signal.aborted) done(r)
          })
          return loader
        })
      : exec()
  }

  pi.registerCommand('agy-acp', {
    description: 'Antigravity ACP status, quota, refresh, or reset',
    getArgumentCompletions: (prefix) => {
      const normalized = prefix.trimStart()
      const items = SUBCOMMANDS.filter((c) => c.startsWith(normalized)).map((value) => ({
        value,
        label: value,
      }))
      return items.length > 0 ? items : null
    },
    handler: async (args, ctx) => {
      if (currentState().kind === 'disposed') return
      const tokens = args.trim().split(/\s+/).filter(Boolean)
      const cmd = tokens[0] ?? ''
      const requestedDisplay = cmd === 'quota' && tokens.length === 2 ? asQuotaDisplay(tokens[1]) : undefined

      if (cmd === 'refresh' && tokens.length === 1) {
        const res = await runWithLoader(ctx, 'Refreshing Antigravity models...', async (rt, sig) => {
          await rt.warmup({ force: true, signal: sig })
          return rt.catalog.list().length
        })
        if (currentState().kind === 'disposed') return
        if (res.status === 'cancelled') return void ctx.ui.notify('Model refresh cancelled', 'info')
        if (res.status === 'error')
          return void ctx.ui.notify(`Antigravity model refresh failed: ${res.error}`, 'error')
        return void ctx.ui.notify(
          `Refreshed Antigravity catalog (${res.value} model${res.value === 1 ? '' : 's'})`,
          'info',
        )
      }

      if (cmd === 'reset' && tokens.length === 1) {
        clearStatus(ctx)
        await reset()
        if (currentState().kind !== 'disposed')
          ctx.ui.notify('Antigravity ACP sessions reset', 'info')
        return
      }

      const isStatus = (cmd === '' || cmd === 'status') && tokens.length <= 1
      const isQuota = cmd === 'quota' && (tokens.length === 1 || requestedDisplay !== undefined)
      if (!isStatus && !isQuota) {
        return void ctx.ui.notify(
          'Usage: /agy-acp [status|quota [used|remaining]|refresh|reset]',
          'warning',
        )
      }

      if (requestedDisplay) {
        quotaDisplay = requestedDisplay
        writeQuotaDisplayPreference(home, quotaDisplay)
      }
      const epoch = uiEpoch
      if (isQuota) {
        const res = await runWithLoader(ctx, 'Fetching Antigravity quota...', (rt) => rt.readQuota(true))
        if (currentState().kind === 'disposed') return
        if (res.status === 'cancelled') {
          if (epoch === uiEpoch) updateStatus(ctx, activeRuntime()?.quota.peek())
          return void ctx.ui.notify('Quota check cancelled', 'info')
        }
        const snapshot: QuotaSnapshot =
          res.status === 'ok'
            ? res.value
            : { status: 'error', updatedAt: new Date().toISOString(), groups: [], error: res.error }
        if (epoch === uiEpoch) updateStatus(ctx, snapshot)
        const notice = formatQuota(snapshot, undefined, quotaDisplay)
        return void ctx.ui.notify(notice.text, notice.level)
      }

      let current = activeRuntime()
      if (!current) {
        const res = await runWithLoader(ctx, 'Waiting for Antigravity reset...', async (rt) => rt)
        if (currentState().kind === 'disposed') return
        if (res.status === 'cancelled') return void ctx.ui.notify('Status check cancelled', 'info')
        if (res.status === 'error') return void ctx.ui.notify(res.error, 'error')
        current = res.value
      }
      const notice = formatStatus(
        current.status(ctx.model?.provider === config.provider ? ctx.model.id : undefined),
      )
      if (epoch === uiEpoch) updateStatus(ctx, activeRuntime()?.quota.peek())
      ctx.ui.notify(notice.text, notice.level)
    },
  })
}
