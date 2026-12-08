import { spawn, type ChildProcess } from 'node:child_process'
import type { AcpSpawner } from './acp-process.ts'

export interface CommandOutput {
  code: number | null
  stdout: string
  stderr: string
  abortedBy?: 'stderr' | 'maxStdout' | 'timeout' | 'signal'
}

export interface CommandOptions {
  maxStdoutBytes?: number
  abortOnStderr?: RegExp
  signal?: AbortSignal
}

export type CommandRunner = (
  argv: readonly string[],
  timeoutMs: number,
  options?: CommandOptions,
) => Promise<CommandOutput>

const DEFAULT_MAX_STDOUT_BYTES = 8 * 1024 * 1024
const MAX_STDERR_TAIL_CHARS = 65_536
const EXIT_DRAIN_MS = 250
const SIGKILL_SETTLE_MS = 500

const STRIPPED_ENV = new Set([
  'GEMINI_API_KEY',
  'GOOGLE_API_KEY',
  'GEMINI_HOME',
  'ELECTRON_RUN_AS_NODE',
  'CHROME_CRASHPAD_PIPE_NAME',
])
const FORCED_ENV = new Set(['AGY_CLI_DISABLE_AUTO_UPDATE', 'PYTHONUNBUFFERED'])
const AUTO_COMPACT_KEY = 'AGY_CLI_AUTO_COMPACT_OVERRIDE'

export function buildAgyEnv(
  baseEnv: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform,
): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {}
  const normalize = (k: string) => (platform === 'win32' ? k.toUpperCase() : k)
  let hasAutoCompact = false
  for (const [key, value] of Object.entries(baseEnv)) {
    if (value === undefined) continue
    const norm = normalize(key)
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

export function redactStderr(text: string): string {
  return text
    .replace(
      /(https:\/\/accounts\.google\.com(?:\/[^\s"'?]*)?)\?[^\s"']+/gi,
      '$1?[REDACTED]',
    )
    .replace(/\bBearer\s+[^\s"'`]+/gi, 'Bearer [REDACTED]')
    .replace(/ya29\.[0-9A-Za-z._-]+/g, '[REDACTED]')
    .replace(/AIza[0-9A-Za-z_-]{20,}/g, '[REDACTED]')
    .replace(
      /\b(access_token|refresh_token|id_token|client_secret|api_key|key)=[^&\s"']+/gi,
      '$1=[REDACTED]',
    )
}

export interface TerminateProcessOptions {
  platform?: NodeJS.Platform
  spawnTaskkill?: (
    command: string,
    args: readonly string[],
    options: { stdio: 'ignore'; windowsHide: true },
  ) => Pick<ChildProcess, 'unref' | 'once'>
  killGroup?: (pid: number, signal: NodeJS.Signals) => void
}

export function terminateProcessTree(
  child: Pick<ChildProcess, 'pid' | 'kill'>,
  signal: NodeJS.Signals,
  options: TerminateProcessOptions = {},
): void {
  const platform = options.platform ?? process.platform
  const killDirect = () => {
    try {
      child.kill(signal)
    } catch {
      // Process already exited.
    }
  }
  if (child.pid === undefined) return killDirect()
  if (platform === 'win32') {
    try {
      const spawnFn =
        options.spawnTaskkill ??
        ((cmd, args, opts) => spawn(cmd, [...args], opts))
      const killer = spawnFn('taskkill', ['/T', '/F', '/PID', String(child.pid)], {
        stdio: 'ignore',
        windowsHide: true,
      })
      killer.unref()
      killer.once('error', killDirect)
      return
    } catch {
      return killDirect()
    }
  }
  try {
    ;(options.killGroup ?? process.kill)(-child.pid, signal)
  } catch {
    killDirect()
  }
}

export const spawnAcp: AcpSpawner = (argv, cwd) => {
  const child = spawn(argv[0]!, argv.slice(1), {
    cwd,
    env: buildAgyEnv(),
    stdio: ['pipe', 'pipe', 'pipe'],
    detached: process.platform !== 'win32',
  })
  let stderr = ''
  child.stderr.setEncoding('utf8')
  child.stderr.on('data', (chunk: string) => {
    stderr = (stderr + chunk).slice(-MAX_STDERR_TAIL_CHARS)
  })
  const exited = new Promise<{ code: number | null; signal: string | null }>(
    (resolve) => {
      child.once('error', (error) => {
        stderr += error.message
        resolve({ code: null, signal: error.message })
      })
      child.once('exit', (code, signal) => resolve({ code, signal }))
    },
  )
  return {
    stdin: child.stdin,
    stdout: child.stdout,
    exited,
    stderrTail: () => redactStderr(stderr),
    terminate: () => {
      terminateProcessTree(child, 'SIGTERM')
      const timer = setTimeout(() => {
        if (child.exitCode === null && child.signalCode === null)
          terminateProcessTree(child, 'SIGKILL')
      }, 5_000)
      timer.unref()
      void exited.then(() => clearTimeout(timer))
    },
  }
}

export const runCommand: CommandRunner = (
  argv,
  timeoutMs,
  options,
): Promise<CommandOutput> =>
  new Promise((resolve) => {
    if (options?.signal?.aborted) {
      resolve({
        code: -1,
        stdout: '',
        stderr: 'command aborted',
        abortedBy: 'signal',
      })
      return
    }
    const maxStdoutBytes = options?.maxStdoutBytes ?? DEFAULT_MAX_STDOUT_BYTES
    const child = spawn(argv[0]!, argv.slice(1), {
      env: buildAgyEnv(),
      stdio: ['ignore', 'pipe', 'pipe'],
      detached: process.platform !== 'win32',
    })
    const stdoutChunks: Buffer[] = []
    const timers: ReturnType<typeof setTimeout>[] = []
    const after = (ms: number, fn: () => void) => {
      const t = setTimeout(fn, ms)
      t.unref()
      timers.push(t)
    }
    let stdoutBytes = 0
    let stderr = ''
    let settled = false
    let exitDrainScheduled = false
    let abortedBy: CommandOutput['abortedBy']

    const finish = (code: number | null, errorMessage?: string): void => {
      if (settled) return
      settled = true
      for (const t of timers) clearTimeout(t)
      options?.signal?.removeEventListener('abort', onSignalAbort)
      const fallback: Record<NonNullable<CommandOutput['abortedBy']>, string> = {
        timeout: 'command timed out',
        maxStdout: `stdout exceeded ${maxStdoutBytes} bytes`,
        signal: 'command aborted',
        stderr: '',
      }
      const redacted = redactStderr(stderr || errorMessage || '')
      const finalStderr =
        redacted.trim().length === 0 && abortedBy !== undefined
          ? fallback[abortedBy]
          : redacted
      resolve({
        code:
          abortedBy !== undefined
            ? code !== null && code !== 0
              ? code
              : -1
            : (code ?? -1),
        stdout: Buffer.concat(stdoutChunks).toString('utf8'),
        stderr: finalStderr,
        ...(abortedBy !== undefined ? { abortedBy } : {}),
      })
    }

    const abort = (reason: NonNullable<CommandOutput['abortedBy']>): void => {
      if (settled || abortedBy !== undefined) return
      abortedBy = reason
      child.stdout.destroy()
      child.stderr.destroy()
      terminateProcessTree(child, 'SIGTERM')
      after(1_000, () => {
        if (settled) return
        terminateProcessTree(child, 'SIGKILL')
        after(SIGKILL_SETTLE_MS, () => finish(child.exitCode))
      })
    }

    const onSignalAbort = () => abort('signal')
    options?.signal?.addEventListener('abort', onSignalAbort, { once: true })
    after(timeoutMs, () => abort('timeout'))

    child.stdout.on('data', (chunk: Buffer) => {
      if (abortedBy !== undefined) return
      stdoutBytes += chunk.length
      if (stdoutBytes > maxStdoutBytes) return abort('maxStdout')
      stdoutChunks.push(chunk)
    })

    child.stderr.setEncoding('utf8')
    child.stderr.on('data', (chunk: string) => {
      const combined = stderr + chunk
      stderr = combined.slice(-MAX_STDERR_TAIL_CHARS)
      if (abortedBy === undefined && options?.abortOnStderr?.test(combined))
        abort('stderr')
    })

    child.once('error', (error) => finish(-1, error.message))
    child.once('exit', (code) => {
      if (settled || exitDrainScheduled) return
      exitDrainScheduled = true
      // Prevent detached grandchildren inheriting stdio pipes from hanging runCommand.
      after(EXIT_DRAIN_MS, () => {
        child.stdout.destroy()
        child.stderr.destroy()
        finish(code)
      })
    })
    child.once('close', (code) => finish(code))
  })
