import { spawn } from 'node:child_process'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { PassThrough } from 'node:stream'
import { fileURLToPath } from 'node:url'
import { DEFAULT_CONFIG } from '../src/util.ts'
import { AntigravityRuntime } from '../src/runtime.ts'

export const FAKE_AGY = join(dirname(fileURLToPath(import.meta.url)), 'fake-agy.mjs')

export const SAMPLE_MODELS = [
  { value: 'gemini-4-neon', name: 'Gemini 4 Neon' },
  { value: 'gemini-4-carbon', name: 'Gemini 4 Carbon' },
  { value: 'gemini-4-argon', name: 'Gemini 4 Argon' },
  { value: 'gemini-4-hydrogen', name: 'Gemini 4 Hydrogen' },
  { value: 'gemini-pro-orchestrator-neon', name: 'Orchestrator (Neon)' },
  { value: 'gemini-pro-orchestrator', name: 'Orchestrator (Carbon)' },
  { value: 'gemini-pro-orchestrator-argon', name: 'Orchestrator (Argon)' },
  { value: 'gemini-3.8-flash', name: 'Gemini 3.8 Flash' },
  { value: 'claude-opus-5-5', name: 'Claude Opus 5.5' },
  { value: 'claude-sonnet-5-5', name: 'Claude Sonnet 5.5' },
  { value: 'gpt-oss-120b-medium', name: 'GPT-OSS 120B (Medium)' },
]

export function tempDir(t, prefix = 'pi-agy-test-') {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  return dir
}

export function isolateEnv(t, overrides = {}) {
  const saved = { ...process.env }
  for (const key of [
    'PI_AGY_HOME',
    'PI_AGY_COMMAND',
    'PI_AGY_QUOTA_DISPLAY',
    'PI_AGY_DEBUG',
    'ANTIGRAVITY_CLI_HOME',
    'AGY_HOME',
    'GEMINI_API_KEY',
    'GOOGLE_API_KEY',
    'GEMINI_HOME',
    'AGY_CLI_AUTO_COMPACT_OVERRIDE',
  ]) {
    delete process.env[key]
  }
  Object.assign(process.env, overrides)
  t.after(() => {
    for (const key of Object.keys(process.env)) {
      if (!(key in saved)) delete process.env[key]
    }
    Object.assign(process.env, saved)
  })
}

export function encodeVarint(n) {
  const out = []
  let v = BigInt(n)
  while (v >= 0x80n) {
    out.push(Number((v & 0x7fn) | 0x80n))
    v >>= 7n
  }
  out.push(Number(v))
  return Uint8Array.from(out)
}

function encodeBytesField(fieldNum, payload) {
  return Buffer.concat([encodeVarint((fieldNum << 3) | 2), encodeVarint(payload.length), payload])
}

export function encodeGenMetadata(maxTokens, estimatedUsed) {
  const parts = []
  if (estimatedUsed !== undefined)
    parts.push(encodeVarint((1 << 3) | 0), encodeVarint(estimatedUsed))
  if (maxTokens !== undefined)
    parts.push(encodeVarint((4 << 3) | 0), encodeVarint(maxTokens))
  return encodeBytesField(1, encodeBytesField(9, encodeBytesField(10, Buffer.concat(parts))))
}

export function spawnFakeAgy(extraEnv = {}) {
  return (argv, cwd) => {
    const child = spawn(process.execPath, [FAKE_AGY, ...argv.slice(1)], {
      cwd,
      env: { ...process.env, ...extraEnv },
      stdio: ['pipe', 'pipe', 'pipe'],
    })
    let stderr = ''
    child.stderr.setEncoding('utf8')
    child.stderr.on('data', (chunk) => {
      stderr += chunk
    })
    const exited = new Promise((resolve) => {
      child.once('exit', (code, signal) => resolve({ code, signal }))
      child.once('error', (err) => resolve({ code: null, signal: err.message }))
    })
    return {
      stdin: child.stdin,
      stdout: child.stdout,
      exited,
      stderrTail: () => stderr,
      terminate: () => child.kill('SIGTERM'),
    }
  }
}

export function makeRuntime(t, opts = {}) {
  const home = opts.home ?? tempDir(t, 'pi-agy-rt-')
  const warnings = []
  let modelChanges = 0
  const runtime = new AntigravityRuntime({
    config: {
      ...DEFAULT_CONFIG,
      command: FAKE_AGY,
      home,
      parkSettleMs: 15,
      ...opts.config,
    },
    spawnAcp: opts.spawnAcp ?? spawnFakeAgy(opts.env),
    runCommand:
      opts.runCommand ??
      (async (argv) =>
        argv[1] === '--version'
          ? { code: 0, stdout: '1.5.23\n', stderr: '' }
          : { code: 0, stdout: sampleUsageJson(), stderr: '' }),
    log: { info: () => {}, warn: (m) => warnings.push(m) },
    onModelsChanged: () => {
      modelChanges++
      opts.onModelsChanged?.()
    },
    relayAfterMs: opts.relayAfterMs,
    quotaNow: opts.quotaNow,
    monotonicNow: opts.monotonicNow,
  })
  t.after(() => runtime.dispose())
  return { runtime, home, warnings, getModelChanges: () => modelChanges }
}

export function makeInMemoryAcpChild(onRpc) {
  const stdin = new PassThrough()
  const stdout = new PassThrough()
  const { promise: exited, resolve: resolveExit } = Promise.withResolvers()
  let buf = ''
  stdin.setEncoding('utf8')
  stdin.on('data', (chunk) => {
    buf += chunk
    for (let nl = buf.indexOf('\n'); nl >= 0; nl = buf.indexOf('\n')) {
      const line = buf.slice(0, nl).trim()
      buf = buf.slice(nl + 1)
      if (!line) continue
      const msg = JSON.parse(line)
      void Promise.resolve(onRpc(msg, (reply) => stdout.write(`${JSON.stringify(reply)}\n`)))
    }
  })
  return {
    stdin,
    stdout,
    exited,
    stderrTail: () => '',
    terminate: () => {
      stdout.end()
      resolveExit({ code: 0, signal: 'SIGTERM' })
    },
    exit: (code = 0, signal = null) => {
      stdout.end()
      resolveExit({ code, signal })
    },
    send: (msg) => stdout.write(`${JSON.stringify(msg)}\n`),
  }
}

export async function collectChunks(iterable) {
  const chunks = []
  for await (const chunk of iterable) chunks.push(chunk)
  return chunks
}

export function sampleUsageJson(overrides) {
  return JSON.stringify({
    command: {
      data: {
        groups: overrides ?? [
          {
            name: 'Gemini Models',
            description: 'Models within this group: Gemini 4 Neon, Gemini 4 Argon, Gemini 3.8 Flash',
            buckets: [
              { id: 'b5h', name: '5h', window: '5h', remaining_fraction: 0.85, reset_time: '2099-01-01T05:00:00Z' },
              {
                id: 'bwk', name: 'weekly', window: 'weekly',
                remaining_fraction: 0.6, reset_time: '2099-01-07T00:00:00Z',
              },
            ],
          },
          {
            name: 'Claude & GPT',
            description:
              'Models within this group: Claude Sonnet 5.5 (Thinking), ' +
              'Claude Opus 5.5 (Thinking), GPT-OSS 120B (Medium)',
            buckets: [
              { id: 'c5h', name: '5h', window: '5h', remaining_fraction: 0.15, reset_time: '2099-01-01T05:00:00Z' },
            ],
          },
        ],
      },
    },
  })
}
