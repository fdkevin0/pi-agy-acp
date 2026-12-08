import type { AcpConfigOption, AcpConfigOptionValue, AcpTierInfo } from './acp-process.ts'
import { asEffort, EFFORT_PATTERN, EFFORTS, isRecord, readJson, writeJson, type Effort } from './util.ts'

export interface CatalogModel { id: string; name: string }
export interface AvailableModel { modelId: string; name?: string }

interface CatalogData {
  models: CatalogModel[]
  efforts: Effort[]
  tier?: { id?: string; name: string }
  supportsImage?: boolean
  binaryFingerprint?: string
}

const EFFORT_SUFFIX_RE = new RegExp(`^(.+)-(${EFFORT_PATTERN})(?:-effort)?$`)

export function flattenConfigOptions(options: AcpConfigOption['options']): AcpConfigOptionValue[] {
  if (!Array.isArray(options)) return []
  return options.flatMap((e) => (!isRecord(e) ? [] : 'group' in e ? (Array.isArray(e.options) ? e.options : []) : [e]))
}

export const findConfigOption = (
  options: readonly AcpConfigOption[] | undefined,
  id: string,
): AcpConfigOption | undefined => options?.find((o) => o.id === id || o.category === id)

export const offeredEffortsFrom = (option: AcpConfigOption | undefined): Effort[] | undefined =>
  option?.options === undefined
    ? undefined
    : flattenConfigOptions(option.options).map((o) => asEffort(o.value)).filter((v): v is Effort => v !== undefined)

const splitEffortSuffix = (id: string): { base: string; effort: Effort } | undefined => {
  const m = EFFORT_SUFFIX_RE.exec(id)
  return m ? { base: m[1]!, effort: m[2] as Effort } : undefined
}

const normalizeTier = (tier: AcpTierInfo | undefined): { id?: string; name: string } | undefined => {
  const name = typeof tier?.name === 'string' ? tier.name.trim() : ''
  if (!name) return undefined
  const id = typeof tier?.id === 'string' ? tier.id.trim() : ''
  return id ? { id, name } : { name }
}

export function nearestEffort(wanted: Effort, offered: readonly Effort[]): Effort {
  if (offered.includes(wanted)) return wanted
  const dist = (e: Effort) => Math.abs(EFFORTS.indexOf(e) - EFFORTS.indexOf(wanted))
  return (
    offered.reduce<Effort | undefined>(
      (best, e) => (best === undefined || dist(e) < dist(best) ? e : best),
      undefined,
    ) ?? wanted
  )
}

const parseEfforts = (raw: unknown): Effort[] =>
  Array.isArray(raw)
    ? raw.map((v) => (typeof v === 'string' ? asEffort(v) : undefined)).filter((v): v is Effort => v !== undefined)
    : []

const isValidCtx = (v: unknown): v is number => typeof v === 'number' && Number.isInteger(v) && v > 0

export class ModelCatalog {
  private readonly data: CatalogData = { models: [], efforts: [] }
  private readonly byModel = new Map<string, Effort[]>()
  private readonly contextWindows = new Map<string, number>()
  private available: readonly AvailableModel[] | undefined
  private currentFingerprint: string | undefined
  private observed = false
  private readonly cachePath: string

  constructor(cachePath: string, binaryFingerprint?: string) {
    this.cachePath = cachePath
    this.currentFingerprint = binaryFingerprint
    this.load(binaryFingerprint)
  }

  hasFreshCache = (): boolean =>
    this.data.models.length > 0 &&
    (this.currentFingerprint === undefined || this.data.binaryFingerprint === this.currentFingerprint)
  isCurrent = (): boolean => this.observed || this.hasFreshCache()
  inputModalities = (): ('text' | 'image')[] => (this.data.supportsImage === false ? ['text'] : ['text', 'image'])
  contextWindowFor = (modelId: string): number | undefined => this.contextWindows.get(modelId)
  list = (): readonly CatalogModel[] => this.data.models
  tier = (): Readonly<{ id?: string; name: string }> | undefined => this.data.tier
  effortList = (): readonly Effort[] => this.data.efforts
  fixedEffort = (id: string): Effort | undefined => splitEffortSuffix(id)?.effort
  effortsFor = (id: string): readonly Effort[] =>
    this.byModel.get(id) ?? (this.fixedEffort(id) === undefined ? this.data.efforts : [])
  supportsEffortSelection = (id: string): boolean => {
    const obs = this.byModel.get(id)
    return obs !== undefined ? obs.length > 0 : this.fixedEffort(id) === undefined
  }

  observeImageSupport(supported: boolean | undefined): boolean {
    if (typeof supported !== 'boolean' || this.data.supportsImage === supported) return false
    const before = this.data.supportsImage !== false
    this.data.supportsImage = supported
    this.save()
    return before !== supported
  }

  syncBinaryFingerprint(fingerprint: string | undefined): boolean {
    if (!fingerprint || this.currentFingerprint === fingerprint) return false
    this.currentFingerprint = fingerprint
    if (this.data.binaryFingerprint === fingerprint) return false
    const hadCtx = this.contextWindows.size > 0
    this.contextWindows.clear()
    this.observed = false
    if (hadCtx) this.save()
    return hadCtx
  }

  observeContextWindow(modelId: string, contextWindow: number | undefined): boolean {
    if (!modelId || !isValidCtx(contextWindow) || this.contextWindows.get(modelId) === contextWindow) return false
    this.contextWindows.set(modelId, contextWindow)
    this.save()
    return true
  }

  observe(
    options: readonly AcpConfigOption[] | undefined,
    available?: readonly AvailableModel[],
    tier?: AcpTierInfo,
  ): boolean {
    const nextTier = normalizeTier(tier)
    if (nextTier !== undefined) this.data.tier = nextTier
    if (available !== undefined && available.length > 0) this.available = available
    if (options === undefined) {
      if (nextTier !== undefined) this.save()
      return false
    }
    const visible = () =>
      JSON.stringify([this.data.models, this.data.efforts, this.data.models.map((m) => this.effortsFor(m.id))])
    const before = visible()
    const modelEntries = flattenConfigOptions(findConfigOption(options, 'model')?.options)
    const levelEfforts = offeredEffortsFrom(findConfigOption(options, 'thought_level')) ?? []
    this.observed = true
    if (modelEntries.length > 0) {
      this.data.models = modelEntries.map((o) => ({ id: o.value, name: o.name ?? o.value }))
      if (this.currentFingerprint !== undefined) this.data.binaryFingerprint = this.currentFingerprint
      const activeIds = new Set(this.data.models.map((m) => m.id))
      for (const id of [...this.byModel.keys()]) if (!activeIds.has(id)) this.byModel.delete(id)
    }
    if (this.available) {
      const byBase = new Map<string, Set<Effort>>()
      const exactIds = new Set<string>()
      for (const { modelId } of this.available) {
        exactIds.add(modelId)
        const split = splitEffortSuffix(modelId)
        if (split) (byBase.get(split.base) ?? byBase.set(split.base, new Set()).get(split.base)!).add(split.effort)
      }
      for (const { id } of this.data.models) {
        const matched = byBase.get(id)
        if (matched) this.byModel.set(id, EFFORTS.filter((e) => matched.has(e)))
        else if (exactIds.has(id)) this.byModel.set(id, [])
      }
    }
    const union = new Set<Effort>(levelEfforts)
    for (const m of this.data.models) for (const e of this.byModel.get(m.id) ?? []) union.add(e)
    if (union.size > 0) this.data.efforts = EFFORTS.filter((e) => union.has(e))
    this.save()
    return before !== visible()
  }

  private save(): void {
    try {
      writeJson(
        this.cachePath,
        {
          models: this.data.models,
          efforts: this.data.efforts,
          byModel: Object.fromEntries(this.byModel),
          contextWindows: Object.fromEntries(this.contextWindows),
          tier: this.data.tier,
          supportsImage: this.data.supportsImage,
          binaryFingerprint: this.data.binaryFingerprint,
        },
        { ifChanged: true },
      )
    } catch {
      // Cache only speeds up the next cold start.
    }
  }

  private load(expectedFingerprint?: string): void {
    const parsed = readJson(this.cachePath)
    if (Object.keys(parsed).length === 0) return
    const storedFp =
      typeof parsed.binaryFingerprint === 'string' && parsed.binaryFingerprint ? parsed.binaryFingerprint : undefined
    this.data.binaryFingerprint = storedFp
    this.data.tier = normalizeTier(isRecord(parsed.tier) ? (parsed.tier as AcpTierInfo) : undefined)
    if (typeof parsed.supportsImage === 'boolean') this.data.supportsImage = parsed.supportsImage
    this.data.efforts = parseEfforts(parsed.efforts)
    if (isRecord(parsed.byModel)) {
      for (const [id, vals] of Object.entries(parsed.byModel)) {
        if (Array.isArray(vals)) this.byModel.set(id, parseEfforts(vals))
      }
    }
    if ((expectedFingerprint === undefined || storedFp === expectedFingerprint) && isRecord(parsed.contextWindows)) {
      for (const [id, val] of Object.entries(parsed.contextWindows)) {
        if (id && isValidCtx(val)) this.contextWindows.set(id, val)
      }
    }
    if (Array.isArray(parsed.models)) {
      this.data.models = parsed.models.filter(
        (m): m is CatalogModel => isRecord(m) && typeof m.id === 'string' && typeof m.name === 'string',
      )
    }
  }
}
