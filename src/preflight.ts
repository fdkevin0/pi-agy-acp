import {
  accessSync,
  constants as fsConstants,
  mkdirSync,
  readdirSync,
  readFileSync,
  realpathSync,
  statSync,
} from 'node:fs'
import { homedir } from 'node:os'
import { delimiter, isAbsolute, join, resolve } from 'node:path'
import { readJson } from './config.ts'
import type { CommandRunner } from './host.ts'
import { removeArtifacts } from './session-db.ts'
import { atomicWriteFile } from './util.ts'

export const BRIDGE_AGENT = 'pi-bridge'
export const MIN_AGY_VERSION: readonly [number, number, number] = [1, 5, 23]

export interface ResolveBinaryOptions {
  platform?: NodeJS.Platform
  env?: NodeJS.ProcessEnv
  home?: string
}

const BRIDGE_AGENT_MD = `---
name: ${BRIDGE_AGENT}
description: "Pi primary-model bridge: no built-in tools, harness tools only"
tools: []
excludeDefaultComponents: true
mainAgent: true
---
Follow the appended system instructions exactly. Act only through the harness tools you are given.
`

const STALE_APP_ARTIFACTS = [
  'conversations',
  'brain',
  'annotations',
  'conversation_summaries.db',
  'conversation_summaries.db-wal',
  'conversation_summaries.db-shm',
  'conversation_summaries.db-journal',
  'jetbox_summaries_proto.pb',
]

function getEnv(env: NodeJS.ProcessEnv, key: string): string | undefined {
  if (env[key] !== undefined) return env[key]
  const lower = key.toLowerCase()
  return Object.entries(env).find(([k, v]) => v !== undefined && k.toLowerCase() === lower)?.[1]
}

function splitPathDirs(env: NodeJS.ProcessEnv, platform: NodeJS.Platform): string[] {
  const sep = platform === 'win32' ? ';' : delimiter
  return (getEnv(env, 'PATH') ?? '')
    .split(sep)
    .map((part) => part.trim().replace(/^"(.*)"$/, '$1'))
    .filter(Boolean)
}

function winPathExtensions(env: NodeJS.ProcessEnv): string[] {
  const raw = (getEnv(env, 'PATHEXT') ?? '.COM;.EXE;.BAT;.CMD')
    .split(';')
    .map((p) => p.trim().toLowerCase())
    .filter(Boolean)
    .map((p) => (p.startsWith('.') ? p : `.${p}`))
  return [...new Set(['.exe', ...raw])]
}

export function resolveAgyBinary(
  configured: string,
  options: ResolveBinaryOptions = {},
): string {
  const platform = options.platform ?? process.platform
  if (configured.length > 0) {
    if (!isAbsolute(configured))
      throw new Error(`antigravity-acp: command must be an absolute path, got ${configured}`)
    if (!isExecutableFile(configured, platform))
      throw new Error(`antigravity-acp: configured agy binary not found at ${configured}`)
    return configured
  }
  const env = options.env ?? process.env
  const home = options.home ?? homedir()
  const pathDirs = splitPathDirs(env, platform)
  const candidates =
    platform === 'win32'
      ? [
          join(getEnv(env, 'LOCALAPPDATA') || join(home, 'AppData', 'Local'), 'agy', 'bin', 'agy.exe'),
          join(home, '.local', 'bin', 'agy.exe'),
          // Prefer native agy.exe across PATH before PATHEXT wrapper shims (e.g. IDE agy.cmd).
          ...pathDirs.map((dir) => join(dir, 'agy.exe')),
          ...pathDirs.flatMap((dir) =>
            winPathExtensions(env)
              .filter((ext) => ext !== '.exe')
              .map((ext) => join(dir, `agy${ext}`)),
          ),
        ]
      : [
          join(home, '.local', 'bin', 'agy'),
          ...pathDirs.map((dir) => join(dir, 'agy')),
        ]
  const found = candidates.find((c) => isExecutableFile(c, platform))
  if (found === undefined) {
    throw new Error(
      'antigravity-acp: the Antigravity CLI (agy) was not found; install it from https://antigravity.google/docs/install?tab=cli and sign in once with `agy` (or `agy acp --login` for headless/SSH setups)',
    )
  }
  return found
}

export function assertSupportedAgyVersion(version: string, binary: string): void {
  const match = /^(?:antigravity(?:\s+cli)?\s+)?v?(\d+)\.(\d+)\.(\d+)\b/i.exec(
    version.trim(),
  )
  if (!match) return
  const [major, minor, patch] = [Number(match[1]), Number(match[2]), Number(match[3])]
  const [minMajor, minMinor, minPatch] = MIN_AGY_VERSION
  const ok =
    major > minMajor ||
    (major === minMajor &&
      (minor > minMinor || (minor === minMinor && patch >= minPatch)))
  if (!ok) {
    throw new Error(
      `antigravity-acp: Antigravity CLI ${version.trim()} at ${binary} is too old (requires >= ${MIN_AGY_VERSION.join('.')}); run \`agy update\` to upgrade`,
    )
  }
}

export function binaryFingerprint(binary: string): string | undefined {
  if (!binary) return undefined
  try {
    const real = realpathSync(binary)
    const st = statSync(real, { bigint: true })
    return st.isFile() ? `${real}:${st.dev}:${st.ino}:${st.size}:${st.mtimeNs}` : undefined
  } catch {
    return undefined
  }
}

export function defaultAgyHomes(
  userHome: string = homedir(),
  env: NodeJS.ProcessEnv = process.env,
): string[] {
  return [
    ...new Set(
      [
        env.ANTIGRAVITY_CLI_HOME,
        env.AGY_HOME,
        join(userHome, '.gemini', 'antigravity-cli'),
      ]
        .map((dir) => dir?.trim())
        .filter((dir): dir is string => Boolean(dir))
        .map((dir) => resolve(dir)),
    ),
  ]
}

export function defaultHome(): string {
  return (
    process.env.PI_AGY_HOME ||
    join(homedir(), '.pi', 'agent', 'cache', 'antigravity-acp')
  )
}

export function isDefaultPiAgyHome(
  home: string,
  userHome: string = homedir(),
  platform: NodeJS.Platform = process.platform,
): boolean {
  const actual = resolve(home)
  const expected = resolve(join(userHome, '.pi', 'agent', 'cache', 'antigravity-acp'))
  return platform === 'win32'
    ? actual.toLowerCase() === expected.toLowerCase()
    : actual === expected
}

export function syncOAuthToken(
  home: string,
  userHome: string = homedir(),
  env: NodeJS.ProcessEnv = process.env,
): void {
  if (!isDefaultPiAgyHome(home, userHome)) return
  const appData = join(home, 'agy')
  const dst = join(appData, 'antigravity-oauth-token')
  const dstStat = statSync(dst, { bigint: true, throwIfNoEntry: false })
  for (const dir of defaultAgyHomes(userHome, env)) {
    const candidate = join(dir, 'antigravity-oauth-token')
    const st = statSync(candidate, { bigint: true, throwIfNoEntry: false })
    if (!st?.isFile() || st.size === 0n) continue
    if (resolve(candidate) === resolve(dst)) return
    if (dstStat !== undefined) {
      if (dstStat.ino !== 0n && dstStat.dev === st.dev && dstStat.ino === st.ino)
        return
      if (dstStat.size > 0n && dstStat.mtimeNs >= st.mtimeNs) return
    }
    mkdirSync(appData, { recursive: true })
    atomicWriteFile(dst, readFileSync(candidate), { mode: 0o600 })
    return
  }
}

export function prepareHome(
  home: string,
  userHome: string = homedir(),
  env: NodeJS.ProcessEnv = process.env,
  onWarn?: (message: string) => void,
): string {
  const pluginDir = join(home, 'config', 'plugins', BRIDGE_AGENT)
  const agentDir = join(pluginDir, 'agents')
  const appData = join(home, 'agy')
  const workspace = join(home, 'workspace')
  mkdirSync(agentDir, { recursive: true })
  mkdirSync(appData, { recursive: true })
  mkdirSync(workspace, { recursive: true })
  atomicWriteFile(
    join(pluginDir, 'plugin.json'),
    `${JSON.stringify({ name: BRIDGE_AGENT }, null, 2)}\n`,
    { ifChanged: true },
  )
  atomicWriteFile(join(agentDir, `${BRIDGE_AGENT}.md`), BRIDGE_AGENT_MD, {
    ifChanged: true,
  })
  removeArtifacts(appData, STALE_APP_ARTIFACTS)
  try {
    removeArtifacts(
      home,
      readdirSync(home).filter((name) => /^acp\.log\.\d+$/.test(name)),
    )
  } catch {
    // Log cleanup is best-effort.
  }
  try {
    syncOAuthToken(home, userHome, env)
  } catch (error) {
    onWarn?.(
      `preflight: OAuth token sync skipped: ${error instanceof Error ? error.message : String(error)}`,
    )
  }
  const settingsPath = join(appData, 'settings.json')
  const settings = readJson(settingsPath)
  atomicWriteFile(
    settingsPath,
    `${JSON.stringify({ ...settings, toolPermission: 'request-review', agentMode: '' }, null, 2)}\n`,
    { ifChanged: true },
  )
  return workspace
}

export async function readVersion(
  binary: string,
  run: CommandRunner,
): Promise<string> {
  try {
    const result = await run([binary, '--version'], 30_000)
    return (result.stdout.trim() || result.stderr.trim()).split('\n')[0] ?? 'unknown'
  } catch {
    return 'unknown'
  }
}

function isExecutableFile(path: string, platform: NodeJS.Platform): boolean {
  try {
    if (!statSync(path).isFile()) return false
    if (platform !== 'win32' && process.platform !== 'win32')
      accessSync(path, fsConstants.X_OK)
    return true
  } catch {
    return false
  }
}
