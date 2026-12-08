import { mkdirSync } from 'node:fs'
import { dirname } from 'node:path'
import type {
  AcpConfigOption,
  AcpConfigOptionValue,
  AcpTierInfo,
} from './acp-process.ts'
import { asEffort, EFFORTS, readJson, type Effort } from './config.ts'
import { atomicWriteFile, isRecord } from './util.ts'

export interface CatalogModel {
  id: string
  name: string
}

export interface AvailableModel {
  modelId: string
  name?: string
}

export function flattenConfigOptions(
  options: AcpConfigOption['options'],
): AcpConfigOptionValue[] {
  if (!Array.isArray(options)) return []
  return options.flatMap((entry) =>
    !isRecord(entry)
      ? []
      : 'group' in entry
        ? Array.isArray(entry.options)
          ? entry.options
          : []
        : [entry],
  )
}

export function findConfigOption(
  options: readonly AcpConfigOption[] | undefined,
  id: string,
): AcpConfigOption | undefined {
  return options?.find((o) => o.id === id || o.category === id)
}

export function offeredEffortsFrom(
  option: AcpConfigOption | undefined,
): Effort[] | undefined {
  if (option?.options === undefined) return undefined
  return flattenConfigOptions(option.options)
    .map((o) => asEffort(o.value))
    .filter((v): v is Effort => v !== undefined)
}

const EFFORT_SUFFIX_RE = /^(.+)-(low|medium|high|xhigh|max)(?:-effort)?$/

function splitEffortSuffix(
  id: string,
): { base: string; effort: Effort } | undefined {
  const m = EFFORT_SUFFIX_RE.exec(id)
  return m ? { base: m[1]!, effort: m[2] as Effort } : undefined
}

function normalizeTier(
  tier: AcpTierInfo | undefined,
): { id?: string; name: string } | undefined {
  const name = typeof tier?.name === 'string' ? tier.name.trim() : ''
  if (!name) return undefined
  const id = typeof tier?.id === 'string' ? tier.id.trim() : ''
  return id ? { id, name } : { name }
}

export function nearestEffort(
  wanted: Effort,
  offered: readonly Effort[],
): Effort {
  if (offered.includes(wanted)) return wanted
  const dist = (e: Effort) => Math.abs(EFFORTS.indexOf(e) - EFFORTS.indexOf(wanted))
  return offered.reduce<Effort | undefined>(
    (best, e) => (best === undefined || dist(e) < dist(best) ? e : best),
    undefined,
  ) ?? wanted
}

function isValidContextWindow(value: unknown): value is number {
  return typeof value === 'number' && Number.isInteger(value) && value > 0
}

function parseEfforts(raw: unknown): Effort[] {
  return Array.isArray(raw)
    ? raw
        .map((v) => (typeof v === 'string' ? asEffort(v) : undefined))
        .filter((v): v is Effort => v !== undefined)
    : []
}

export class ModelCatalog {
  private models: CatalogModel[]
  private tierInfo: { id?: string; name: string } | undefined
  private efforts: Effort[] = []
  /** Empty array marks a fixed-effort or non-selectable model. */
  private readonly byModel = new Map<string, Effort[]>()
  private readonly contextWindows = new Map<string, number>()
  private supportsImageInput: boolean | undefined
  private available: readonly AvailableModel[] | undefined
  private currentFingerprint: string | undefined
  private observedFingerprint: string | undefined
  private observed = false
  private readonly cachePath: string

  constructor(cachePath: string, binaryFingerprint?: string) {
    this.cachePath = cachePath
    this.currentFingerprint = binaryFingerprint
    this.models = this.load(binaryFingerprint) ?? []
  }

  isObserved(): boolean {
    return this.observed
  }

  hasFreshCache(): boolean {
    return (
      this.models.length > 0 &&
      (this.currentFingerprint === undefined ||
        this.observedFingerprint === this.currentFingerprint)
    )
  }

  isCurrent(): boolean {
    return this.observed || this.hasFreshCache()
  }

  inputModalities(): ('text' | 'image')[] {
    return this.supportsImageInput === false ? ['text'] : ['text', 'image']
  }

  observeImageSupport(supported: boolean | undefined): boolean {
    if (typeof supported !== 'boolean' || this.supportsImageInput === supported)
      return false
    const before = this.supportsImageInput !== false
    this.supportsImageInput = supported
    this.save()
    return before !== supported
  }

  syncBinaryFingerprint(fingerprint: string | undefined): boolean {
    if (!fingerprint || this.currentFingerprint === fingerprint) return false
    this.currentFingerprint = fingerprint
    if (this.observedFingerprint === fingerprint) return false
    const hadContextWindows = this.contextWindows.size > 0
    this.contextWindows.clear()
    this.observed = false
    if (hadContextWindows) this.save()
    return hadContextWindows
  }

  contextWindowFor(modelId: string): number | undefined {
    return this.contextWindows.get(modelId)
  }

  observeContextWindow(
    modelId: string,
    contextWindow: number | undefined,
  ): boolean {
    if (!modelId || !isValidContextWindow(contextWindow)) return false
    if (this.contextWindows.get(modelId) === contextWindow) return false
    this.contextWindows.set(modelId, contextWindow)
    this.save()
    return true
  }

  list(): readonly CatalogModel[] {
    return this.models
  }

  tier(): Readonly<{ id?: string; name: string }> | undefined {
    return this.tierInfo
  }

  effortList(): readonly Effort[] {
    return this.efforts
  }

  effortsFor(id: string): readonly Effort[] {
    return this.byModel.get(id) ?? (this.fixedEffort(id) === undefined ? this.efforts : [])
  }

  supportsEffortSelection(id: string): boolean {
    const observed = this.byModel.get(id)
    return observed !== undefined ? observed.length > 0 : this.fixedEffort(id) === undefined
  }

  fixedEffort(id: string): Effort | undefined {
    return splitEffortSuffix(id)?.effort
  }

  observe(
    options: readonly AcpConfigOption[] | undefined,
    available?: readonly AvailableModel[],
    tier?: AcpTierInfo,
  ): boolean {
    const nextTier = normalizeTier(tier)
    if (nextTier !== undefined) this.tierInfo = nextTier
    if (available !== undefined && available.length > 0) this.available = available
    if (options === undefined) {
      if (nextTier !== undefined) this.save()
      return false
    }
    const beforeVisible = JSON.stringify([
      this.models,
      this.efforts,
      this.models.map((m) => this.effortsFor(m.id)),
    ])
    const modelEntries = flattenConfigOptions(findConfigOption(options, 'model')?.options)
    const levelEfforts = offeredEffortsFrom(findConfigOption(options, 'thought_level')) ?? []
    this.observed = true
    if (modelEntries.length > 0) {
      this.models = modelEntries.map((o) => ({ id: o.value, name: o.name ?? o.value }))
      if (this.currentFingerprint !== undefined)
        this.observedFingerprint = this.currentFingerprint
      const activeIds = new Set(this.models.map((m) => m.id))
      for (const id of [...this.byModel.keys()]) {
        if (!activeIds.has(id)) this.byModel.delete(id)
      }
    }
    this.deriveEfforts()
    const union = new Set<Effort>(levelEfforts)
    for (const model of this.models) {
      for (const effort of this.byModel.get(model.id) ?? []) union.add(effort)
    }
    if (union.size > 0) this.efforts = EFFORTS.filter((e) => union.has(e))
    this.save()
    const afterVisible = JSON.stringify([
      this.models,
      this.efforts,
      this.models.map((m) => this.effortsFor(m.id)),
    ])
    return beforeVisible !== afterVisible
  }

  private deriveEfforts(): void {
    if (!this.available) return
    const byBase = new Map<string, Set<Effort>>()
    const exactIds = new Set<string>()
    for (const entry of this.available) {
      exactIds.add(entry.modelId)
      const split = splitEffortSuffix(entry.modelId)
      if (!split) continue
      let set = byBase.get(split.base)
      if (!set) {
        set = new Set<Effort>()
        byBase.set(split.base, set)
      }
      set.add(split.effort)
    }
    for (const model of this.models) {
      const matched = byBase.get(model.id)
      if (matched) this.byModel.set(model.id, EFFORTS.filter((e) => matched.has(e)))
      else if (exactIds.has(model.id)) this.byModel.set(model.id, [])
    }
  }

  private save(): void {
    try {
      mkdirSync(dirname(this.cachePath), { recursive: true })
      const payload = `${JSON.stringify(
        {
          models: this.models,
          efforts: this.efforts,
          byModel: Object.fromEntries(this.byModel),
          contextWindows: Object.fromEntries(this.contextWindows),
          tier: this.tierInfo,
          supportsImage: this.supportsImageInput,
          binaryFingerprint: this.observedFingerprint,
        },
        null,
        2,
      )}\n`
      atomicWriteFile(this.cachePath, payload, { ifChanged: true })
    } catch {
      // Cache only speeds up the next cold start.
    }
  }

  private load(expectedFingerprint?: string): CatalogModel[] | undefined {
    const parsed = readJson(this.cachePath)
    if (Object.keys(parsed).length === 0) return undefined
    const storedFingerprint =
      typeof parsed.binaryFingerprint === 'string' && parsed.binaryFingerprint.length > 0
        ? parsed.binaryFingerprint
        : undefined
    const fingerprintMatches =
      expectedFingerprint === undefined || storedFingerprint === expectedFingerprint
    this.observedFingerprint = storedFingerprint
    this.tierInfo = normalizeTier(
      isRecord(parsed.tier) ? (parsed.tier as AcpTierInfo) : undefined,
    )
    if (typeof parsed.supportsImage === 'boolean')
      this.supportsImageInput = parsed.supportsImage
    const efforts = parseEfforts(parsed.efforts)
    if (efforts.length > 0) this.efforts = efforts
    if (isRecord(parsed.byModel)) {
      for (const [id, values] of Object.entries(parsed.byModel)) {
        if (Array.isArray(values)) this.byModel.set(id, parseEfforts(values))
      }
    }
    if (fingerprintMatches && isRecord(parsed.contextWindows)) {
      for (const [id, value] of Object.entries(parsed.contextWindows)) {
        if (id.length > 0 && isValidContextWindow(value))
          this.contextWindows.set(id, value)
      }
    }
    const models = Array.isArray(parsed.models)
      ? parsed.models.filter(
          (m): m is CatalogModel =>
            isRecord(m) && typeof m.id === 'string' && typeof m.name === 'string',
        )
      : []
    return models.length > 0 ? models : undefined
  }
}
