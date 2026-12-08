import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { chmodSync, mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs'
import { request as httpRequest } from 'node:http'
import { join } from 'node:path'
import { PassThrough } from 'node:stream'
import { test } from 'node:test'
import { AcpProcess } from '../src/acp-process.ts'
import { readQuotaDisplayPreference, writeQuotaDisplayPreference } from '../src/config.ts'
import { buildAgyEnv, redactStderr, runCommand, terminateProcessTree } from '../src/host.ts'
import { JsonRpcClosedError, JsonRpcPeer, JsonRpcRemoteError, MAX_LINE_CHARS } from '../src/jsonrpc.ts'
import { McpBridge } from '../src/mcp-bridge.ts'
import {
  assertSupportedAgyVersion,
  binaryFingerprint,
  prepareHome,
  resolveAgyBinary,
  syncOAuthToken,
} from '../src/preflight.ts'
import { abortable, atomicWriteFile, KeyedMutex } from '../src/util.ts'
import { makeInMemoryAcpChild, tempDir } from './helpers.mjs'

function echoRpcHandler(method, params) {
  if (method === 'echo') return { echoed: params }
  throw new JsonRpcRemoteError(method, { code: -32601, message: 'nope' })
}

function initOnlyAcpHandler(msg, reply) {
  if (msg.method === 'initialize') reply({ jsonrpc: '2.0', id: msg.id, result: { protocolVersion: 1 } })
}

function makeToolRouter(handlers) {
  return (req) => handlers[req.name](req)
}

function postChunkedOversize(url, headers) {
  return new Promise((resolve, reject) => {
    const req = httpRequest(url, { method: 'POST', headers: { ...headers, 'transfer-encoding': 'chunked' } }, (res) => {
      res.resume()
      res.on('end', () => resolve(res.statusCode))
    })
    req.on('error', (err) => {
      if (req.res) return
      reject(err)
    })
    const half = Buffer.alloc(4.5 * 1024 * 1024, 0x78)
    req.write(half)
    req.write(half)
    req.end()
  })
}

test('JsonRpcPeer handles split frames, incoming requests/errors, malformed lines, and >16 MiB frame overflow', async () => {
  const input = new PassThrough()
  const output = new PassThrough()
  const written = []
  const errors = []
  const notifications = []
  output.setEncoding('utf8')
  output.on('data', (d) => written.push(d))

  const peer = new JsonRpcPeer(input, output, {
    onRequest: echoRpcHandler,
    onNotification: (method, params) => notifications.push({ method, params }),
    onProtocolError: (d) => errors.push(d),
  })

  // Split frames + malformed line does not close link.
  const reqP = peer.request('ping', { a: 1 })
  input.write('not-json\n{"jsonrpc":"2.0","method":"notify","par')
  input.write('ams":{"x":1}}\n{"jsonrpc":"2.0","id":1,"result":{"ok":true}}\n')
  assert.deepEqual(await reqP, { ok: true })
  assert.deepEqual(notifications, [{ method: 'notify', params: { x: 1 } }])
  assert.equal(errors.length, 1)

  // Incoming request succeeds and unknown request returns -32601.
  input.write('{"jsonrpc":"2.0","id":7,"method":"echo","params":"hi"}\n')
  input.write('{"jsonrpc":"2.0","id":8,"method":"unknown","params":{}}\n')
  await new Promise((r) => setImmediate(r))
  const joined = written.join('')
  assert.match(joined, /"id":7,"result":\{"echoed":"hi"\}/)
  assert.match(joined, /"id":8,"error":\{"code":-32601/)

  // Frame > 16 MiB closes peer and rejects pending requests.
  const pendingP = peer.request('slow', {})
  input.write('a'.repeat(MAX_LINE_CHARS + 10))
  await assert.rejects(() => pendingP, JsonRpcClosedError)
  assert.equal(peer.isClosed, true)
})

test('AcpProcess terminates child on peer self-close and refuses unsupported agent RPCs', async () => {
  let terminated = false
  const child = makeInMemoryAcpChild(initOnlyAcpHandler)
  const origTerminate = child.terminate
  child.terminate = () => {
    terminated = true
    origTerminate()
  }
  const proc = new AcpProcess({
    argv: ['agy', 'acp'],
    cwd: process.cwd(),
    spawn: () => child,
    clientName: 'test',
    clientVersion: '0.0.1',
  })
  await proc.start(5_000)

  // Unsupported agent request gets -32601.
  const replies = []
  child.stdin.on('data', (chunk) => replies.push(chunk.toString()))
  child.send({ jsonrpc: '2.0', id: 99, method: 'fs/read_text_file', params: {} })
  await new Promise((r) => setImmediate(r))
  assert.match(replies.join(''), /"id":99,"error":\{"code":-32601/)

  // Oversized frame triggers peer close and terminates child.
  child.stdout.write('x'.repeat(MAX_LINE_CHARS + 5))
  assert.equal(terminated, true)
  assert.equal(proc.alive, false)
})

test('McpBridge enforces tenant auth, 404/405/413/parse errors, chunked 413, SSE commit + disconnect skip, and clean close', async (t) => {
  const { promise: toolStarted, resolve: markToolStarted } = Promise.withResolvers()
  const { promise: toolBlocked, resolve: releaseTool } = Promise.withResolvers()
  const { promise: discStarted, resolve: markDiscStarted } = Promise.withResolvers()
  const { promise: discCommitted, resolve: resolveDiscCommitted } = Promise.withResolvers()
  let toolAborted = false
  let commitCalls = 0
  let discFinalizeCalls = 0
  const bridge = new McpBridge(
    {
      authorize: (tenant, token) => tenant === 't1' && token === 'sec',
      listTools: () => [{ name: 'bash', description: 'run', inputSchema: { type: 'object' } }],
      callTool: makeToolRouter({
        bash: (req) =>
          req.commit(() => {
            commitCalls++
            return { content: [{ type: 'text', text: 'committed-ok' }] }
          }),
        disconnect: async (req) => {
          const { promise: aborted, resolve: onAbort } = Promise.withResolvers()
          req.signal.addEventListener('abort', onAbort, { once: true })
          markDiscStarted()
          await aborted
          const result = req.commit(() => {
            discFinalizeCalls++
            return { content: [{ type: 'text', text: 'must-not-finalize' }] }
          })
          resolveDiscCommitted(result)
          return result
        },
        hang: async (req) => {
          req.signal.addEventListener('abort', () => {
            toolAborted = true
            releaseTool()
          })
          markToolStarted()
          await toolBlocked
          return { content: [{ type: 'text', text: 'late' }] }
        },
      }),
    },
    { keepAliveMs: 60_000 },
  )
  await bridge.start()
  t.after(() => bridge.close())

  const auth = { authorization: 'Bearer sec', 'content-type': 'application/json' }

  // 404 wrong path, 401 missing/wrong auth, 405 GET, 200 DELETE.
  assert.equal((await fetch(`${bridge.url}/a/b`, { method: 'POST', headers: auth })).status, 404)
  assert.equal((await fetch(`${bridge.url}/t1`, { method: 'POST' })).status, 401)
  assert.equal((await fetch(`${bridge.url}/t1`, { method: 'GET', headers: auth })).status, 405)
  assert.equal((await fetch(`${bridge.url}/t1`, { method: 'DELETE', headers: auth })).status, 200)

  // Parse error -> 400 -32700; notifications only -> 202; oversized Content-Length and chunked POST -> 413.
  const badJson = await fetch(`${bridge.url}/t1`, { method: 'POST', headers: auth, body: '{bad' })
  assert.equal(badJson.status, 400)
  assert.equal((await badJson.json()).error.code, -32700)
  assert.equal(
    (await fetch(`${bridge.url}/t1`, { method: 'POST', headers: auth, body: JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }) })).status,
    202,
  )
  const huge = await fetch(`${bridge.url}/t1`, { method: 'POST', headers: auth, body: 'x'.repeat(8 * 1024 * 1024 + 16) })
  assert.equal(huge.status, 413)
  assert.equal(await postChunkedOversize(`${bridge.url}/t1`, auth), 413)

  // Initialize records handshake; tools/call streams SSE result via commit().
  assert.equal(bridge.hasHandshake('t1'), false)
  const initRes = await fetch(`${bridge.url}/t1`, {
    method: 'POST',
    headers: auth,
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: {} }),
  })
  assert.equal(initRes.status, 200)
  assert.equal(bridge.hasHandshake('t1'), true)

  const callRes = await fetch(`${bridge.url}/t1`, {
    method: 'POST',
    headers: auth,
    body: JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'bash', arguments: {} } }),
  })
  assert.match(callRes.headers.get('content-type') ?? '', /text\/event-stream/)
  assert.match(await callRes.text(), /committed-ok/)
  assert.equal(commitCalls, 1)

  // Client disconnect before commit() skips finalize() and returns cancelled error result.
  const discAc = new AbortController()
  const discReq = fetch(`${bridge.url}/t1`, {
    method: 'POST',
    headers: auth,
    signal: discAc.signal,
    body: JSON.stringify({ jsonrpc: '2.0', id: 20, method: 'tools/call', params: { name: 'disconnect', arguments: {} } }),
  }).catch(() => null)
  await discStarted
  discAc.abort()
  await discReq
  const discResult = await discCommitted
  assert.equal(discFinalizeCalls, 0)
  assert.equal(discResult.isError, true)
  assert.match(discResult.content[0].text, /cancelled/)

  // close() destroys open SSE call and aborts in-flight tool immediately.
  const hangReq = fetch(`${bridge.url}/t1`, {
    method: 'POST',
    headers: auth,
    body: JSON.stringify({ jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'hang', arguments: {} } }),
  }).catch(() => null)
  await toolStarted
  await bridge.close()
  await hangReq
  assert.equal(toolAborted, true)
})

test('host.ts sanitizes env, redacts stderr secrets, terminates process trees, and bounds runCommand', async () => {
  const env = buildAgyEnv(
    { GEMINI_API_KEY: 'secret', GOOGLE_API_KEY: 'secret2', PATH: '/usr/bin', AGY_CLI_DISABLE_AUTO_UPDATE: '0' },
    'linux',
  )
  assert.equal(env.GEMINI_API_KEY, undefined)
  assert.equal(env.GOOGLE_API_KEY, undefined)
  assert.equal(env.AGY_CLI_DISABLE_AUTO_UPDATE, '1')
  assert.equal(env.PYTHONUNBUFFERED, '1')
  assert.equal(env.AGY_CLI_AUTO_COMPACT_OVERRIDE, '100%')

  const customCompact = buildAgyEnv({ agy_cli_auto_compact_override: '80%' }, 'win32')
  assert.equal(customCompact.AGY_CLI_AUTO_COMPACT_OVERRIDE, undefined)
  assert.equal(customCompact.agy_cli_auto_compact_override, '80%')

  const scrubbed = redactStderr(
    'Bearer tok123 ya29.abc_123 AIzaSyAbCdEfGhIjKlMnOpQrStUv https://accounts.google.com/o/oauth2/auth?code=secret&state=1 access_token=xyz',
  )
  assert.equal(scrubbed.includes('tok123'), false)
  assert.equal(scrubbed.includes('ya29.'), false)
  assert.equal(scrubbed.includes('AIza'), false)
  assert.equal(scrubbed.includes('code=secret'), false)
  assert.equal(scrubbed.includes('xyz'), false)

  // Process tree kill: Unix uses -pid, win32 uses taskkill /T /F /PID with fallback.
  const killed = []
  terminateProcessTree({ pid: 42, kill: () => {} }, 'SIGTERM', {
    platform: 'linux',
    killGroup: (pid, sig) => killed.push([pid, sig]),
  })
  assert.deepEqual(killed, [[-42, 'SIGTERM']])

  const taskkillCalls = []
  let directKilled = false
  terminateProcessTree(
    { pid: 99, kill: () => { directKilled = true } },
    'SIGTERM',
    {
      platform: 'win32',
      spawnTaskkill: (cmd, args) => {
        taskkillCalls.push([cmd, args])
        const ee = new EventEmitter()
        ee.unref = () => {}
        queueMicrotask(() => ee.emit('error', new Error('ENOENT')))
        return ee
      },
    },
  )
  await new Promise((r) => setImmediate(r))
  assert.deepEqual(taskkillCalls, [['taskkill', ['/T', '/F', '/PID', '99']]])
  assert.equal(directKilled, true)

  // runCommand enforces maxStdoutBytes and abortOnStderr.
  const capped = await runCommand(
    [process.execPath, '-e', 'process.stdout.write("a".repeat(2048))'],
    5_000,
    { maxStdoutBytes: 256 },
  )
  assert.equal(capped.abortedBy, 'maxStdout')

  const authAbort = await runCommand(
    [process.execPath, '-e', 'process.stderr.write("Authentication required\\n"); setInterval(() => {}, 1000)'],
    5_000,
    { abortOnStderr: /Authentication required/ },
  )
  assert.equal(authAbort.abortedBy, 'stderr')
})

test('preflight discovers binaries on Unix/Windows, checks version, syncs OAuth only for default home, and writes isolated settings', (t) => {
  const root = tempDir(t, 'pi-pre-')
  const binDir = join(root, 'bin')
  mkdirSync(binDir, { recursive: true })
  const unixBin = join(binDir, 'agy')
  writeFileSync(unixBin, '#!/bin/sh\necho 1.5.23\n')
  chmodSync(unixBin, 0o755)
  assert.equal(resolveAgyBinary('', { platform: 'linux', env: { PATH: binDir }, home: root }), unixBin)
  assert.equal(typeof binaryFingerprint(unixBin), 'string')

  const winDir = join(root, 'winbin')
  mkdirSync(winDir, { recursive: true })
  const winCmd = join(winDir, 'agy.cmd')
  const winExe = join(winDir, 'agy.exe')
  writeFileSync(winCmd, '@echo off')
  assert.equal(resolveAgyBinary('', { platform: 'win32', env: { Path: winDir, PATHEXT: '.CMD;.EXE' }, home: root }), winCmd)
  writeFileSync(winExe, 'exe')
  assert.equal(resolveAgyBinary('', { platform: 'win32', env: { Path: winDir, PATHEXT: '.CMD;.EXE' }, home: root }), winExe)

  assert.doesNotThrow(() => assertSupportedAgyVersion('Antigravity CLI 1.5.23', unixBin))
  assert.throws(() => assertSupportedAgyVersion('1.5.22', unixBin), /too old/)

  // OAuth sync copies to default PI_AGY_HOME with 0600, never into custom home.
  const userHome = join(root, 'user')
  const agyHome = join(userHome, '.gemini', 'antigravity-cli')
  const defaultPiHome = join(userHome, '.pi', 'agent', 'cache', 'antigravity-acp')
  const customPiHome = join(root, 'custom-pi-home')
  mkdirSync(agyHome, { recursive: true })
  writeFileSync(join(agyHome, 'antigravity-oauth-token'), 'oauth-secret')

  syncOAuthToken(customPiHome, userHome, {})
  assert.equal(statSync(join(customPiHome, 'agy', 'antigravity-oauth-token'), { throwIfNoEntry: false }), undefined)

  prepareHome(defaultPiHome, userHome, {})
  const copied = join(defaultPiHome, 'agy', 'antigravity-oauth-token')
  assert.equal(readFileSync(copied, 'utf8'), 'oauth-secret')
  const settings = JSON.parse(readFileSync(join(defaultPiHome, 'agy', 'settings.json'), 'utf8'))
  assert.equal(settings.toolPermission, 'request-review')
  assert.equal(settings.agentMode, '')
})

test('util and config helpers support atomic writes, mutex serialization, abortable waits, and quota display persistence', async (t) => {
  const dir = tempDir(t, 'pi-util-')
  const file = join(dir, 'data.txt')
  atomicWriteFile(file, 'hello', { mode: 0o600 })
  assert.equal(readFileSync(file, 'utf8'), 'hello')
  atomicWriteFile(file, 'hello', { ifChanged: true })
  assert.throws(() => atomicWriteFile(dir, 'nope'), /non-file/)

  writeQuotaDisplayPreference(dir, 'remaining')
  assert.equal(readQuotaDisplayPreference(dir), 'remaining')

  const mutex = new KeyedMutex()
  const order = []
  const r1 = await mutex.acquire('k')
  const p2 = mutex.acquire('k').then((r2) => {
    order.push(2)
    r2()
  })
  order.push(1)
  r1()
  await p2
  assert.deepEqual(order, [1, 2])

  const ac = new AbortController()
  const never = new Promise(() => {})
  ac.abort(new Error('stopped'))
  await assert.rejects(() => abortable(never, ac.signal), /stopped/)
})
