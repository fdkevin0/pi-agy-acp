import { asEffort, EFFORTS, type Effort } from './config.ts'
import {
  clampFraction,
  type QuotaBucket,
  type QuotaGroup,
  type QuotaSnapshot,
} from './quota.ts'

export interface QuotaModelRef {
  readonly id: string
  readonly name?: string
}

export const EXPLICIT_MEMBERS_PREFIX = /^\s*models within this group:\s*/i
const CLAUSE_SPLIT = /[,;\n/|&+]+|\b(?:and|or)\b/i
const ID_DATE_SUFFIX = /[-_](?:20\d{2}[-_]\d{2}[-_]\d{2}|20\d{6})$/i
const EFFORT_PATTERN = [...EFFORTS].sort((a, b) => b.length - a.length).join('|')
const ID_QUAL_SUFFIX = new RegExp(`[-_](?:(${EFFORT_PATTERN})(?:[-_]effort)?|thinking)$`, 'i')
const GROUP_QUAL_SUFFIX = new RegExp(
  `\\s*\\((${EFFORT_PATTERN}|thinking)\\)(?=\\s*(?:models?|groups?)?[\\s.!?)]*$)`,
  'i',
)

const SPECIFIER = /^\d+(?:\.\d+)*b?$/
const VENDOR_TOKENS = new Set(['google', 'anthropic', 'openai'])
const FAMILY_TOKENS = new Set(['gemini', 'claude', 'gpt'])
const GROUP_NOISE = new Set(['model', 'models', 'group', 'groups'])
const GENERIC_TOKENS = new Set([
  ...VENDOR_TOKENS,
  ...FAMILY_TOKENS,
  ...GROUP_NOISE,
  'all',
  'other',
  'default',
  'general',
])

interface Phrase {
  readonly tokens: readonly string[]
  readonly words: readonly string[]
  readonly specs: readonly string[]
  readonly effort: Effort | undefined
  readonly canonical: string
}

function normalizeTokens(text: string): string[] {
  return (
    text
      .toLowerCase()
      .replace(/(?<=\d)-(?=\d{1,2}(?![a-z0-9.]))/g, '.')
      .match(/[a-z0-9]+(?:\.[0-9]+)*(?:b(?![a-z0-9]))?/g) ?? []
  )
}

function parseClause(raw: string, stripNoise = false): Phrase {
  let text = raw.trim().replace(/[.!?]+$/, '')
  let effort: Effort | undefined
  while (text.length > 0) {
    const noDate = text.replace(ID_DATE_SUFFIX, '')
    if (noDate !== text) {
      text = noDate
      continue
    }
    const gq = GROUP_QUAL_SUFFIX.exec(text)
    if (gq) {
      effort = asEffort(gq[1]!.toLowerCase()) ?? effort
      text = text.slice(0, gq.index) + text.slice(gq.index + gq[0].length)
      continue
    }
    const iq = ID_QUAL_SUFFIX.exec(text)
    if (iq) {
      effort = asEffort(iq[1]?.toLowerCase()) ?? effort
      text = text.slice(0, iq.index)
      continue
    }
    break
  }
  const base = normalizeTokens(text)
  const fallback = base.length === 0
  const tokens = [...(fallback ? normalizeTokens(raw) : base)]
  while (tokens.length >= 2 && VENDOR_TOKENS.has(tokens[0]!)) tokens.shift()
  const cleaned =
    stripNoise && tokens.filter((t) => !GROUP_NOISE.has(t)).length >= 2
      ? tokens.filter((t) => !GROUP_NOISE.has(t))
      : tokens
  const words = cleaned.filter((t) => !SPECIFIER.test(t))
  const specs = cleaned.filter((t) => SPECIFIER.test(t))
  return {
    tokens: cleaned,
    words,
    specs,
    effort: fallback ? undefined : effort,
    canonical: `${words.join(' ')}|${specs.join(' ')}`,
  }
}

function isBroaderVariant(g: Phrase, m: Phrase): boolean {
  if (g.tokens.length < 2 || !g.tokens[0] || g.tokens[0] !== m.tokens[0]) return false
  if (g.words.length >= 2 && g.specs.length === 0)
    return g.words.join(' ') === m.words.join(' ')
  const modelVersions = m.specs.filter((s) => !s.endsWith('b'))
  return (
    g.words.length === 1 &&
    g.specs.length === 1 &&
    !g.specs[0]!.endsWith('b') &&
    modelVersions.length === 1 &&
    modelVersions[0] === g.specs[0]
  )
}

function selectQuotaGroups(snapshot: QuotaSnapshot, model?: QuotaModelRef): QuotaGroup[] {
  if (!model) return []
  const rawCandidates = [parseClause(model.id), ...(model.name ? [parseClause(model.name)] : [])]
    .filter((p) => p.tokens.length > 0)
  if (rawCandidates.length === 0) return []
  const effort = rawCandidates.find((c) => c.effort)?.effort
  const candidates = rawCandidates.map((c) => ({ ...c, effort }))

  const indexed = snapshot.groups.map((group) => {
    const explicit = EXPLICIT_MEMBERS_PREFIX.test(group.description)
    const raw = explicit ? group.description.replace(EXPLICIT_MEMBERS_PREFIX, '') : group.name
    const genericFamilies = new Set<string>()
    const phrases: Phrase[] = []
    for (const part of raw.split(CLAUSE_SPLIT)) {
      const toks = normalizeTokens(part)
      if (!explicit && toks.length > 0 && toks.every((t) => GENERIC_TOKENS.has(t))) {
        for (const t of toks) if (FAMILY_TOKENS.has(t)) genericFamilies.add(t)
        continue
      }
      const phrase = parseClause(part, true)
      if (phrase.tokens.length > 0) phrases.push(phrase)
    }
    return { group, explicit, phrases, genericFamilies }
  })

  const matches = (
    phrases: readonly Phrase[],
    rel: (g: Phrase, m: Phrase) => boolean,
    qual: (g: Phrase, m: Phrase) => boolean,
  ) => phrases.some((p) => candidates.some((c) => qual(p, c) && rel(p, c)))

  const isExact = (g: Phrase, m: Phrase) => g.canonical === m.canonical

  // Fail closed when a matching pool is effort-capped and the model ref carries no effort.
  const omittedEffort = (g: Phrase, m: Phrase) => g.effort !== undefined && m.effort === undefined
  if (indexed.some((e) => matches(e.phrases, isExact, omittedEffort) || matches(e.phrases, isBroaderVariant, omittedEffort)))
    return []

  const effortOk = (g: Phrase, m: Phrase) => g.effort === undefined || g.effort === m.effort
  const authoritative: QuotaGroup[] = []
  const variantOnly: QuotaGroup[] = []
  for (const e of indexed) {
    const exact = matches(e.phrases, isExact, effortOk)
    const variant = matches(e.phrases, isBroaderVariant, effortOk)
    if (exact || (e.explicit && variant)) authoritative.push(e.group)
    else if (variant) variantOnly.push(e.group)
  }
  if (authoritative.length > 0)
    return variantOnly.length === 1 ? [...authoritative, variantOnly[0]!] : authoritative
  if (variantOnly.length === 1) return variantOnly
  if (variantOnly.length > 1) return []

  const family = [model.id, model.name]
    .map((t) => (t ? normalizeTokens(t).find((tok) => !VENDOR_TOKENS.has(tok)) : undefined))
    .find((tok) => tok !== undefined && FAMILY_TOKENS.has(tok))
  if (!family) return []
  const generic = indexed.filter((e) => !e.explicit && e.genericFamilies.has(family))
  return generic.length === 1 ? [generic[0]!.group] : []
}

export function quotaForModel(
  snapshot: QuotaSnapshot,
  model?: QuotaModelRef,
): { group: QuotaGroup; bucket: QuotaBucket; fraction: number } | undefined {
  if (snapshot.status !== 'ok') return undefined
  let lowest: ReturnType<typeof quotaForModel>
  for (const group of selectQuotaGroups(snapshot, model)) {
    for (const bucket of group.buckets) {
      const fraction = clampFraction(bucket.remainingFraction)
      if (fraction !== undefined && (!lowest || fraction < lowest.fraction))
        lowest = { group, bucket, fraction }
    }
  }
  return lowest
}
