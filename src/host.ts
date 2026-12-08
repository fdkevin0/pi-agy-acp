import { spawn, type ChildProcess } from 'node:child_process'
import {
  accessSync, constants as fsConstants, mkdirSync, readdirSync, readFileSync, realpathSync, statSync,
} from 'node:fs'
import { homedir } from 'node:os'
import { delimiter, isAbsolute, join, resolve } from 'node:path'
import type { Readable } from 'node:stream'
import type { AcpSpawner } from './acp-process.ts'
import { removeArtifacts } from './session-db.ts'
import { atomicWriteFile, readJson, writeJson } from './util.ts'

export const BRIDGE_AGENT = 'pi-bridge'
export const MIN_AGY_VERSION: readonly [number, number, number] = [1, 5, 23]

export interface CommandOutput {
  code: number | null; stdout: string; stderr: string; abortedBy?: 'stderr' | 'maxStdout' | 'timeout'
}
export interface CommandOptions { maxStdoutBytes?: number; abortOnStderr?: RegExp }
export type CommandRunner = (
  argv: readonly string[], timeoutMs: number, options?: CommandOptions,
) => Promise<CommandOutput>
export interface ResolveBinaryOptions { platform?: NodeJS.Platform; env?: NodeJS.ProcessEnv; home?: string }
export interface TerminateProcessOptions {
  platform?: NodeJS.Platform
  spawnTaskkill?: (
    command: string, args: readonly string[], options: { stdio: 'ignore'; windowsHide: true },
  ) => Pick<ChildProcess, 'unref' | 'once'>
  killGroup?: (pid: number, signal: NodeJS.Signals) => void
}

const DEFAULT_MAX_STDOUT_BYTES = 8 * 1024 * 1024
const MAX_STDERR_TAIL_CHARS = 65_536
const EXIT_DRAIN_MS = 250
const SIGKILL_SETTLE_MS = 500
const STRIPPED_ENV = new Set([
  'GEMINI_API_KEY', 'GOOGLE_API_KEY', 'GEMINI_HOME', 'ELECTRON_RUN_AS_NODE', 'CHROME_CRASHPAD_PIPE_NAME',
])
const FORCED_ENV = new Set(['AGY_CLI_DISABLE_AUTO_UPDATE', 'PYTHONUNBUFFERED'])
const AUTO_COMPACT_KEY = 'AGY_CLI_AUTO_COMPACT_OVERRIDE'
const STALE_APP_ARTIFACTS = [
  'conversations', 'brain', 'annotations', 'conversation_summaries.db',
  'conversation_summaries.db-wal', 'conversation_summaries.db-shm',
  'conversation_summaries.db-journal', 'jetbox_summaries_proto.pb',
]
const BRIDGE_AGENT_MD = [
  '---',
  `name: ${BRIDGE_AGENT}`,
  'description: "Pi primary-model bridge: no built-in tools, harness tools only"',
  'tools: []',
  'excludeDefaultComponents: true',
  'mainAgent: true',
  '---',
  'Follow the appended system instructions exactly. Act only through the harness tools you are given.',
  '',
].join('\n')

export function buildAgyEnv(
  baseEnv: NodeJS.ProcessEnv = process.env, platform: NodeJS.Platform = process.platform,
): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {}
  let hasAutoCompact = false
  for (const [key, value] of Object.entries(baseEnv)) {
    if (value === undefined) continue
    const norm = platform === 'win32' ? key.toUpperCase() : key
    if (STRIPPED_ENV.has(norm) || FORCED_ENV.has(norm)) continue
    if (norm === AUTO_COMPACT_KEY) hasAutoCompact = true
    env[key] = value
  }
  env.AGY_CLI_DISABLE_AUTO_UPDATE = '1'
  env.PYTHONUNBUFFERED = '1'
  // Keep agy's internal auto-compaction at 100% so Pi owns compaction unless explicitly overridden.
  if (!hasAutoCompact) env[AUTO_COMPACT_KEY] = '100%'
  return env
}

export const redactStderr = (text: string): string => text
  .replace(/(https:\/\/accounts\.google\.com(?:\/[^\s"'?]*)?)\?[^\s"']+/gi, '$1?[REDACTED]')
  .replace(/\bBearer\s+[^\s"'`]+/gi, 'Bearer [REDACTED]')
  .replace(/ya29\.[0-9A-Za-z._-]+/g, '[REDACTED]')
  .replace(/AIza[0-9A-Za-z_-]{20,}/g, '[REDACTED]')
  .replace(/\b(access_token|refresh_token|id_token|client_secret|api_key|key)=[^&\s"']+/gi, '$1=[REDACTED]')

export function terminateProcessTree(
  child: Pick<ChildProcess, 'pid' | 'kill'>, signal: NodeJS.Signals, options: TerminateProcessOptions = {},
): void {
  const platform = options.platform ?? process.platform
  const killDirect = () => { try { child.kill(signal) } catch { /* Process already exited. */ } }
  if (child.pid === undefined) return killDirect()
  if (platform === 'win32') {
    try {
      const spawnFn = options.spawnTaskkill ?? ((cmd, args, opts) => spawn(cmd, [...args], opts))
      const killer = spawnFn(
        'taskkill', ['/T', '/F', '/PID', String(child.pid)], { stdio: 'ignore', windowsHide: true },
      )
      killer.unref(); killer.once('error', killDirect)
      return
    } catch { return killDirect() }
  }
  try { (options.killGroup ?? process.kill)(-child.pid, signal) } catch { killDirect() }
}

function trackStderr(stream: Readable, onChunk?: (combined: string) => void) {
  let tail = ''
  stream.setEncoding('utf8')
  stream.on('data', (chunk: string) => {
    const combined = tail + chunk
    tail = combined.slice(-MAX_STDERR_TAIL_CHARS)
    onChunk?.(combined)
  })
  return { get: () => tail, append: (s: string) => { tail += s } }
}

const spawnOptions = (cwd?: string) => ({ cwd, env: buildAgyEnv(), detached: process.platform !== 'win32' })

export const spawnAcp: AcpSpawner = (argv, cwd) => {
  const child = spawn(argv[0]!, argv.slice(1), { ...spawnOptions(cwd), stdio: ['pipe', 'pipe', 'pipe'] })
  const stderr = trackStderr(child.stderr)
  const exited = new Promise<{ code: number | null; signal: string | null }>((resolve) => {
    child.once('error', (error) => { stderr.append(error.message); resolve({ code: null, signal: error.message }) })
    child.once('exit', (code, signal) => resolve({ code, signal }))
  })
  return {
    stdin: child.stdin, stdout: child.stdout, exited,
    stderrTail: () => redactStderr(stderr.get()),
    terminate: () => {
      terminateProcessTree(child, 'SIGTERM')
      const t = setTimeout(() => {
        if (child.exitCode === null && child.signalCode === null) terminateProcessTree(child, 'SIGKILL')
      }, 5_000)
      t.unref()
      void exited.then(() => clearTimeout(t))
    },
  }
}

export const runCommand: CommandRunner = (argv, timeoutMs, options) => new Promise((resolve) => {
  const maxStdoutBytes = options?.maxStdoutBytes ?? DEFAULT_MAX_STDOUT_BYTES
  const child = spawn(argv[0]!, argv.slice(1), { ...spawnOptions(), stdio: ['ignore', 'pipe', 'pipe'] })
  const stdoutChunks: Buffer[] = [], timers: ReturnType<typeof setTimeout>[] = []
  const after = (ms: number, fn: () => void) => { const t = setTimeout(fn, ms); t.unref(); timers.push(t) }
  let stdoutBytes = 0, settled = false, exitDrainScheduled = false
  let abortedBy: CommandOutput['abortedBy']

  const finish = (code: number | null, errorMessage?: string) => {
    if (settled) return
    settled = true
    for (const t of timers) clearTimeout(t)
    const fallback = { timeout: 'command timed out', maxStdout: `stdout exceeded ${maxStdoutBytes} bytes`, stderr: '' }
    const redacted = redactStderr(stderr.get() || errorMessage || '')
    resolve({
      code: abortedBy !== undefined ? (code !== null && code !== 0 ? code : -1) : (code ?? -1),
      stdout: Buffer.concat(stdoutChunks).toString('utf8'),
      stderr: redacted.trim().length === 0 && abortedBy !== undefined ? fallback[abortedBy] : redacted,
      ...(abortedBy !== undefined ? { abortedBy } : {}),
    })
  }
  const abort = (reason: NonNullable<CommandOutput['abortedBy']>) => {
    if (settled || abortedBy !== undefined) return
    abortedBy = reason
    child.stdout.destroy(); child.stderr.destroy()
    terminateProcessTree(child, 'SIGTERM')
    after(1_000, () => {
      if (settled) return
      terminateProcessTree(child, 'SIGKILL')
      after(SIGKILL_SETTLE_MS, () => finish(child.exitCode))
    })
  }
  const stderr = trackStderr(child.stderr, (combined) => {
    if (abortedBy === undefined && options?.abortOnStderr?.test(combined)) abort('stderr')
  })
  after(timeoutMs, () => abort('timeout'))
  child.stdout.on('data', (chunk: Buffer) => {
    if (abortedBy !== undefined) return
    if ((stdoutBytes += chunk.length) > maxStdoutBytes) return abort('maxStdout')
    stdoutChunks.push(chunk)
  })
  child.once('error', (error) => finish(-1, error.message))
  child.once('exit', (code) => {
    if (settled || exitDrainScheduled) return
    exitDrainScheduled = true
    // Prevent detached grandchildren inheriting stdio pipes from hanging runCommand.
    after(EXIT_DRAIN_MS, () => { child.stdout.destroy(); child.stderr.destroy(); finish(code) })
  })
  child.once('close', (code) => finish(code))
})

const getEnv = (env: NodeJS.ProcessEnv, key: string): string | undefined =>
  env[key] ?? Object.entries(env).find(([k, v]) => v !== undefined && k.toLowerCase() === key.toLowerCase())?.[1]

function isExecutableFile(path: string, platform: NodeJS.Platform): boolean {
  try {
    if (!statSync(path).isFile()) return false
    if (platform !== 'win32' && process.platform !== 'win32') accessSync(path, fsConstants.X_OK)
    return true
  } catch { return false }
}

export function resolveAgyBinary(configured: string, options: ResolveBinaryOptions = {}): string {
  const platform = options.platform ?? process.platform
  if (configured.length > 0) {
    if (!isAbsolute(configured)) throw new Error(`antigravity-acp: command must be an absolute path, got ${configured}`)
    if (!isExecutableFile(configured, platform))
      throw new Error(`antigravity-acp: configured agy binary not found at ${configured}`)
    return configured
  }
  const env = options.env ?? process.env, home = options.home ?? homedir()
  const pathDirs = (getEnv(env, 'PATH') ?? '').split(platform === 'win32' ? ';' : delimiter)
    .map((p) => p.trim().replace(/^"(.*)"$/, '$1')).filter(Boolean)
  const winExts = [...new Set(
    (getEnv(env, 'PATHEXT') ?? '.COM;.EXE;.BAT;.CMD').split(';')
      .map((p) => p.trim().toLowerCase()).filter(Boolean)
      .map((p) => (p.startsWith('.') ? p : `.${p}`)).filter((e) => e !== '.exe'),
  )]
  // Prefer native agy.exe across PATH before PATHEXT wrapper shims (e.g. IDE agy.cmd).
  const candidates = platform === 'win32'
    ? [
        join(getEnv(env, 'LOCALAPPDATA') || join(home, 'AppData', 'Local'), 'agy', 'bin', 'agy.exe'),
        join(home, '.local', 'bin', 'agy.exe'),
        ...pathDirs.map((d) => join(d, 'agy.exe')),
        ...pathDirs.flatMap((d) => winExts.map((ext) => join(d, `agy${ext}`))),
      ]
    : [join(home, '.local', 'bin', 'agy'), ...pathDirs.map((d) => join(d, 'agy'))]
  const found = candidates.find((c) => isExecutableFile(c, platform))
  if (!found) {
    throw new Error(
      'antigravity-acp: the Antigravity CLI (agy) was not found; install it from ' +
        'https://antigravity.google/docs/install?tab=cli and sign in once with `agy` ' +
        '(or `agy acp --login` for headless/SSH setups)',
    )
  }
  return found
}

export function assertSupportedAgyVersion(version: string, binary: string): void {
  const m = /^(?:antigravity(?:\s+cli)?\s+)?v?(\d+)\.(\d+)\.(\d+)\b/i.exec(version.trim())
  if (!m) return
  const [maj, min, pat] = [Number(m[1]), Number(m[2]), Number(m[3])], [minMaj, minMin, minPat] = MIN_AGY_VERSION
  if (maj < minMaj || (maj === minMaj && (min < minMin || (min === minMin && pat < minPat)))) {
    throw new Error(
      `antigravity-acp: Antigravity CLI ${version.trim()} at ${binary} is too old ` +
        `(requires >= ${MIN_AGY_VERSION.join('.')}); run \`agy update\` to upgrade`,
    )
  }
}

export function binaryFingerprint(binary: string): string | undefined {
  if (!binary) return undefined
  try {
    const real = realpathSync(binary), st = statSync(real, { bigint: true })
    return st.isFile() ? `${real}:${st.dev}:${st.ino}:${st.size}:${st.mtimeNs}` : undefined
  } catch { return undefined }
}

export const defaultAgyHomes = (userHome: string = homedir(), env: NodeJS.ProcessEnv = process.env): string[] => [
  ...new Set([env.ANTIGRAVITY_CLI_HOME, env.AGY_HOME, join(userHome, '.gemini', 'antigravity-cli')]
    .map((d) => d?.trim()).filter((d): d is string => Boolean(d)).map((d) => resolve(d))),
]
export const defaultHome = (): string =>
  process.env.PI_AGY_HOME || join(homedir(), '.pi', 'agent', 'cache', 'antigravity-acp')

export function isDefaultPiAgyHome(
  home: string, userHome: string = homedir(), platform: NodeJS.Platform = process.platform,
): boolean {
  const actual = resolve(home), expected = resolve(join(userHome, '.pi', 'agent', 'cache', 'antigravity-acp'))
  return platform === 'win32' ? actual.toLowerCase() === expected.toLowerCase() : actual === expected
}

export function syncOAuthToken(home: string, userHome: string = homedir(), env: NodeJS.ProcessEnv = process.env): void {
  if (!isDefaultPiAgyHome(home, userHome)) return
  const appData = join(home, 'agy'), dst = join(appData, 'antigravity-oauth-token')
  const dstStat = statSync(dst, { bigint: true, throwIfNoEntry: false })
  for (const dir of defaultAgyHomes(userHome, env)) {
    const candidate = join(dir, 'antigravity-oauth-token')
    const st = statSync(candidate, { bigint: true, throwIfNoEntry: false })
    if (!st?.isFile() || st.size === 0n) continue
    if (resolve(candidate) === resolve(dst)) return
    const sameFile = dstStat && dstStat.ino !== 0n && dstStat.dev === st.dev && dstStat.ino === st.ino
    if (sameFile || (dstStat && dstStat.size > 0n && dstStat.mtimeNs >= st.mtimeNs)) return
    mkdirSync(appData, { recursive: true })
    atomicWriteFile(dst, readFileSync(candidate), { mode: 0o600 })
    return
  }
}

export function prepareHome(
  home: string, userHome: string = homedir(), env: NodeJS.ProcessEnv = process.env, onWarn?: (message: string) => void,
): string {
  const pluginDir = join(home, 'config', 'plugins', BRIDGE_AGENT), agentDir = join(pluginDir, 'agents')
  const appData = join(home, 'agy'), workspace = join(home, 'workspace'), settingsPath = join(appData, 'settings.json')
  for (const dir of [agentDir, appData, workspace]) mkdirSync(dir, { recursive: true })
  writeJson(join(pluginDir, 'plugin.json'), { name: BRIDGE_AGENT }, { ifChanged: true })
  atomicWriteFile(join(agentDir, `${BRIDGE_AGENT}.md`), BRIDGE_AGENT_MD, { ifChanged: true })
  removeArtifacts(appData, STALE_APP_ARTIFACTS)
  try { removeArtifacts(home, readdirSync(home).filter((n) => /^acp\.log\.\d+$/.test(n))) } catch { /* Best-effort. */ }
  try { syncOAuthToken(home, userHome, env) }
  catch (e) { onWarn?.(`preflight: OAuth token sync skipped: ${e instanceof Error ? e.message : String(e)}`) }
  writeJson(
    settingsPath, { ...readJson(settingsPath), toolPermission: 'request-review', agentMode: '' }, { ifChanged: true },
  )
  return workspace
}

export async function readVersion(binary: string, run: CommandRunner): Promise<string> {
  try {
    const res = await run([binary, '--version'], 30_000)
    return (res.stdout.trim() || res.stderr.trim()).split('\n')[0] ?? 'unknown'
  } catch { return 'unknown' }
}
