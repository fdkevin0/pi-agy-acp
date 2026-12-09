import assert from 'node:assert/strict'
import { test } from 'node:test'
import { existsSync, mkdirSync, symlinkSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { prepareHome } from '../src/host.ts'
import {
  classifyErrorText,
  classifyStepErrorPayload,
  extractContextWindowMetadata,
  readSessionCursors,
  readSessionTurnData,
  removeSessionArtifacts,
} from '../src/session-db.ts'
import { encodeGenMetadata, tempDir } from './helpers.mjs'

const makeTempHome = (t) => tempDir(t, 'pi-session-db-')
const BLOB_512K = encodeGenMetadata(512_000)
const BLOB_128K = encodeGenMetadata(131_072)
const BLOB_BOTH = encodeGenMetadata(512_000, 1234)
const BLOB_ONLY_EST = encodeGenMetadata(undefined, 1234)
const BLOB_UNRELATED = Uint8Array.from([0x12, 0x01, 0x00])

function expectStepErr(payload, reachedModel, code, msgPattern) {
  const err = classifyStepErrorPayload(payload, reachedModel)
  assert.equal(err?.code, code)
  assert.match(err?.message ?? '', msgPattern)
  return err
}

test(
  'classifyStepErrorPayload classifies QUOTA_EXHAUSTED in JSON/proto-text, validates retry delays, and' +
    ' distinguishes rate/context limits',
  () => {
  const realJsonPayload = JSON.stringify({
    error: {
      code: 429,
      message: 'You have exhausted your capacity on this model.',
      status: 'RESOURCE_EXHAUSTED',
      details: [
        {
          '@type': 'type.googleapis.com/google.rpc.ErrorInfo',
          reason: 'QUOTA_EXHAUSTED',
          metadata: { quotaResetTimeStamp: '2026-11-22T18:30:00Z', quotaResetDelay: '32m51.529394773s' },
        },
        { '@type': 'type.googleapis.com/google.rpc.RetryInfo', retryDelay: '1971.5s' },
      ],
    },
  })
  expectStepErr(
    realJsonPayload,
    false,
    'QUOTA',
    /quota exceeded \(resets at 2026-11-22T18:30:00Z, retry in 32m51\.529394773s\)/i,
  )
  expectStepErr(
    'details:{reason:QUOTA_EXHAUSTED metadata:{' +
      'quotaResetTimeStamp:"2026-11-22T19:00:00Z" quotaResetDelay:"250\u00b5s"}}',
    false,
    'QUOTA',
    /resets at 2026-11-22T19:00:00Z, retry in 250\u00b5s/,
  )
  expectStepErr('details:{reason:QUOTA_EXHAUSTED retryDelay:250\u03bcs}', false, 'QUOTA', /retry in 250\u03bcs/)
  expectStepErr('details:{reason:QUOTA_EXHAUSTED retryDelay:1h2m3s}', false, 'QUOTA', /retry in 1h2m3s/)
  // Invalid, zero, or negative durations are ignored rather than echoed.
  assert.equal(
    classifyStepErrorPayload('details:{reason:QUOTA_EXHAUSTED retryDelay:-10s}', false)?.message,
    'Antigravity quota exceeded',
  )
  assert.equal(
    classifyStepErrorPayload('details:{reason:QUOTA_EXHAUSTED retryDelay:0s}', false)?.message,
    'Antigravity quota exceeded',
  )
  assert.equal(
    classifyStepErrorPayload('details:{reason:QUOTA_EXHAUSTED retryDelay:5x}', false)?.message,
    'Antigravity quota exceeded',
  )

  expectStepErr('HTTP 429 RESOURCE_EXHAUSTED: QUOTA_EXHAUSTED', false, 'QUOTA', /quota exceeded/i)
  expectStepErr('5-hour usage limit reached', false, 'QUOTA', /quota exceeded/i)
  expectStepErr('HTTP 429 RESOURCE_EXHAUSTED: 5-hour usage limit reached', false, 'QUOTA', /quota exceeded/i)

  expectStepErr('RESOURCE_EXHAUSTED', false, 'RATE_LIMIT', /429 RESOURCE_EXHAUSTED/)
  expectStepErr('rate limit reached', false, 'RATE_LIMIT', /rate limit/i)
  expectStepErr('You have exceeded your current rate limit', false, 'RATE_LIMIT', /rate limit/i)
  expectStepErr('HTTP 429: You exceeded your API rate limit', false, 'RATE_LIMIT', /429 RESOURCE_EXHAUSTED/)
  expectStepErr('HTTP 429: You exceeded your per-minute rate limit', false, 'RATE_LIMIT', /429 RESOURCE_EXHAUSTED/)
  expectStepErr(
    "HTTP 429 RESOURCE_EXHAUSTED: Quota exceeded for quota metric 'Generate Content API requests per minute'",
    false,
    'RATE_LIMIT',
    /429 RESOURCE_EXHAUSTED/,
  )

  expectStepErr('context window limit reached', false, 'CONTEXT_WINDOW_EXCEEDED', /context window exceeded/i)
  expectStepErr('token limit reached', false, 'CONTEXT_WINDOW_EXCEEDED', /context window exceeded/i)
})

test(
  'classifyStepErrorPayload classifies thinking signatures, 429/404/400/401/403/overload, and rejects bare numbers',
  () => {
    const sigExpected = {
      code: 'PROVIDER_ERROR',
      needsRebuild: true,
      message: 'Antigravity rejected an invalid thinking signature; rebuilding session on the next turn',
    }
    assert.deepEqual(
      classifyStepErrorPayload('HTTP 400: messages.3.content.0.thinking.signature: Field required', false),
      sigExpected,
    )
    assert.deepEqual(
      classifyStepErrorPayload('Bad request: messages.12.content.4: Invalid `signature` in `thinking` block', true),
      sigExpected,
    )

    expectStepErr(
      '{"error":{"code":429,"status":"RESOURCE_EXHAUSTED","retryDelay":"12.5s"}}',
      false,
      'RATE_LIMIT',
      /retry in 12\.5s/,
    )
    expectStepErr('upstream failed: HTTP 429 Too Many Requests', false, 'RATE_LIMIT', /429 RESOURCE_EXHAUSTED/)
    expectStepErr('request rejected (code 429)', false, 'RATE_LIMIT', /429 RESOURCE_EXHAUSTED/)

    assert.deepEqual(classifyStepErrorPayload('upstream failed: HTTP 404 NOT_FOUND', false), {
      code: 'UNKNOWN_MODEL',
      message: 'Antigravity model is unavailable (404 NOT_FOUND)',
    })
    assert.deepEqual(classifyStepErrorPayload('{"code": 404, "message": "stream gone"}', true), {
      code: 'SERVER',
      message: 'Antigravity upstream stream returned 404 after reaching the model',
    })
    expectStepErr('upstream error (code 404)', true, 'SERVER', /after reaching the model/)

    assert.deepEqual(
      classifyStepErrorPayload(
        'Agent execution terminated due to error.' +
          ' INVALID_ARGUMENT (code 400): Unable to process input image. HTTP 400 Bad Request',
        false,
      ),
      {
        code: 'INVALID_REQUEST',
        message: 'Antigravity rejected the request (400 INVALID_ARGUMENT): Unable to process input image',
      },
    )
    assert.deepEqual(classifyStepErrorPayload('{"error":{"code":400,"status":"INVALID_ARGUMENT"}}', true), {
      code: 'INVALID_REQUEST',
      message: 'Antigravity rejected the request (400 INVALID_ARGUMENT)',
    })

    expectStepErr(
      JSON.stringify({
        error: {
          code: 400,
          status: 'INVALID_ARGUMENT',
          message: 'Input exceeds the maximum number of tokens (1048576).',
        },
      }),
      false,
      'CONTEXT_WINDOW_EXCEEDED',
      /maximum number of tokens/,
    )
    expectStepErr('Input exceeds context window capacity', false, 'CONTEXT_WINDOW_EXCEEDED', /context window exceeded/i)
    assert.equal(classifyStepErrorPayload('context deadline exceeded', false), undefined)

    expectStepErr(
      '{"error":{"code":401,"status":"UNAUTHENTICATED","message":"Invalid credentials"}}',
      false,
      'AUTH',
      /agy acp --login/,
    )
    expectStepErr(
      JSON.stringify({
        error: {
          code: 403,
          status: 'PERMISSION_DENIED',
          message: 'Account is not enabled for this preview model.',
        },
      }),
      false,
      'SERVER',
      /Account is not enabled for this preview model/,
    )
    const overloaded = expectStepErr(
      'upstream backend overloaded, please retry shortly',
      false,
      'RATE_LIMIT',
      /overloaded|capacity/i,
    )
    assert.doesNotMatch(overloaded.message, /429 RESOURCE_EXHAUSTED/)

    // Bare 400/401/403/404/429 in IDs or empty payloads must not false-positive.
    assert.equal(
      classifyStepErrorPayload(
        'API error (attempt 1): request failed: EOF trace_id=550e8400-e29b-404d-a429-446655440000',
        false,
      ),
      undefined,
    )
    assert.equal(classifyStepErrorPayload('request_id=req_429_404_ok internal error', true), undefined)
    assert.equal(classifyStepErrorPayload('trace_id=req_400_ok transient EOF', false), undefined)
    assert.equal(classifyStepErrorPayload('trace_id=req_401_403_ok transient EOF', false), undefined)
    assert.equal(classifyStepErrorPayload('', false), undefined)

    // Unified classifyErrorText handles timeout (including compound tokens), auth, quota, and returns null otherwise.
    assert.equal(classifyErrorText('context deadline exceeded')?.code, 'TIMEOUT')
    assert.equal(classifyErrorText('request_timeout')?.code, 'TIMEOUT')
    assert.equal(classifyErrorText('ConnectTimeout')?.code, 'TIMEOUT')
    assert.equal(classifyErrorText('HTTP 401 UNAUTHENTICATED')?.code, 'AUTH')
    assert.equal(classifyErrorText('Prepaid balance exhausted')?.code, 'QUOTA')
    assert.equal(classifyErrorText('context canceled'), null)
  },
)

test(
  'readSessionCursors and readSessionTurnData handle missing DBs, idx=0 steps, BLOB/TEXT payloads, and stamp gating',
  (t) => {
  const home = makeTempHome(t)
  assert.deepEqual(readSessionCursors(home, 'missing'), { nextMetaIdx: 0, lastStepIdx: -1 })
  assert.equal(readSessionTurnData(home, 'missing', { metaFloorIdx: 0 }), undefined)

  const convDir = join(home, 'agy', 'conversations')
  mkdirSync(convDir, { recursive: true })
  const dbPath = join(convDir, 'sess-1.db')
  const db = new DatabaseSync(dbPath)
  t.after(() => db.close())
  db.exec(`
    PRAGMA journal_mode=WAL;
    CREATE TABLE gen_metadata (idx integer PRIMARY KEY, data blob);
    CREATE TABLE steps (idx integer PRIMARY KEY, step_type integer NOT NULL, step_payload blob);
  `)

  assert.deepEqual(readSessionCursors(home, 'sess-1'), { nextMetaIdx: 0, lastStepIdx: -1 })

  // Step at idx = 0 (TEXT payload) must be caught when lastStepIdx = -1.
  db.prepare('INSERT INTO gen_metadata (idx, data) VALUES (?, ?)').run(0, BLOB_BOTH)
  db.prepare('INSERT INTO steps (idx, step_type, step_payload) VALUES (?, ?, ?)').run(
    0,
    17,
    '{"reason":"QUOTA_EXHAUSTED","quotaResetDelay":"500ms"}',
  )

  const first = readSessionTurnData(home, 'sess-1', {
    metaFloorIdx: 0,
    turnMetaFloorIdx: 0,
    lastStepIdx: -1,
    checkStepsError: true,
  })
  assert.equal(first?.maxContextTokens, 512_000)
  assert.equal(first?.estimatedTokensUsed, 1234)
  assert.equal(first?.hiddenError?.code, 'QUOTA')
  assert.match(first?.hiddenError?.message ?? '', /retry in 500ms/)
  assert.equal(typeof first?.stamp, 'string')

  // Unchanged stamp skips opening SQLite and returns { unchanged: true, stamp }.
  assert.deepEqual(
    readSessionTurnData(home, 'sess-1', { metaFloorIdx: 0, turnMetaFloorIdx: 0, ifChangedSince: first.stamp }),
    { unchanged: true, stamp: first.stamp },
  )

  // Proof that stamp gate skips opening SQLite even on an unreadable/corrupt file.
  writeFileSync(join(convDir, 'corrupt-gated.db'), 'not-a-sqlite-file')
  const corruptStamp = readSessionTurnData(home, 'corrupt-gated', { metaFloorIdx: null })?.stamp
  assert.equal(typeof corruptStamp, 'string')
  assert.deepEqual(
    readSessionTurnData(home, 'corrupt-gated', { metaFloorIdx: 0, ifChangedSince: corruptStamp }),
    { unchanged: true, stamp: corruptStamp },
  )
  assert.equal(readSessionTurnData(home, 'corrupt-gated', { metaFloorIdx: 0 }), undefined)

  // Subsequent writes advance cursors and test BLOB payload + reachedModel distinction.
  assert.deepEqual(readSessionCursors(home, 'sess-1'), { nextMetaIdx: 1, lastStepIdx: 0 })
  const insertStep = db.prepare('INSERT INTO steps (idx, step_type, step_payload) VALUES (?, ?, ?)')
  insertStep.run(1, 15, Buffer.from('model output', 'utf8'))
  insertStep.run(2, 17, Buffer.from('upstream HTTP 404 NOT_FOUND', 'utf8'))

  const afterModel = readSessionTurnData(home, 'sess-1', { metaFloorIdx: 0, lastStepIdx: 0, checkStepsError: true })
  assert.equal(afterModel?.hiddenError?.code, 'SERVER')
  assert.match(afterModel?.hiddenError?.message ?? '', /after reaching the model/)

  // Retried step_type = 17 followed by step_type = 15 yields no hiddenError.
  insertStep.run(3, 15, Buffer.from('recovered reply', 'utf8'))
  const recovered = readSessionTurnData(home, 'sess-1', { metaFloorIdx: 0, lastStepIdx: 0, checkStepsError: true })
  assert.equal(recovered?.hiddenError, undefined)
})

test('readSessionTurnData bounds gen_metadata scan with LIMIT and resolves dual floors in one pass', (t) => {
  const home = makeTempHome(t)
  const convDir = join(home, 'agy', 'conversations')
  mkdirSync(convDir, { recursive: true })
  const db = new DatabaseSync(join(convDir, 'bounded.db'))
  t.after(() => db.close())
  db.exec('CREATE TABLE gen_metadata (idx integer PRIMARY KEY, data blob);')
  const insert = db.prepare('INSERT INTO gen_metadata (idx, data) VALUES (?, ?)')

  insert.run(1, BLOB_128K)
  Array.from({ length: 69 }, (_, i) => i + 2).forEach((idx) => insert.run(idx, BLOB_UNRELATED))

  assert.equal(readSessionTurnData(home, 'bounded', { metaFloorIdx: 0 })?.maxContextTokens, undefined)
  assert.equal(readSessionTurnData(home, 'bounded', { metaFloorIdx: 0, maxMetaRows: 70 })?.maxContextTokens, 131_072)

  // Dual floors: row 71 has maxContextTokens (modelFloor=71), row 72 has only estimatedTokensUsed (turnFloor=72).
  insert.run(71, BLOB_512K)
  insert.run(72, BLOB_ONLY_EST)
  const dual = readSessionTurnData(home, 'bounded', { metaFloorIdx: 71, turnMetaFloorIdx: 72 })
  assert.equal(dual?.maxContextTokens, 512_000)
  assert.equal(dual?.estimatedTokensUsed, 1234)
})

function seedRelativeFiles(home, relPaths) {
  for (const rel of relPaths) {
    const full = join(home, rel)
    mkdirSync(join(full, '..'), { recursive: true })
    writeFileSync(full, rel)
  }
}

test('session db validates session ids, fails closed on stat errors, and scopes artifact cleanup by sessionId', (t) => {
  const home = makeTempHome(t)
  assert.equal(readSessionCursors(home, '../escape'), null)
  assert.equal(readSessionCursors(home, 'a/b'), null)
  assert.deepEqual(readSessionCursors(home, 'missing-session'), { nextMetaIdx: 0, lastStepIdx: -1 })

  // ELOOP on a cyclic symlink fails closed as invalid instead of throwing.
  mkdirSync(join(home, 'agy/conversations'), { recursive: true })
  symlinkSync('loop.db', join(home, 'agy/conversations/loop.db'))
  assert.equal(readSessionCursors(home, 'loop'), null)

  seedRelativeFiles(home, [
    'agy/conversations/clean-me.db',
    'agy/conversations/clean-me.db-wal',
    'agy/conversations/clean-me.db-shm',
    'agy/conversations/clean-me.db-journal',
    'agy/brain/clean-me/note.md',
    'agy/annotations/clean-me.pbtxt',
    'agy/conversations/keep-me.db-journal',
    'agy/annotations/keep-me.pbtxt',
  ])
  removeSessionArtifacts(home, 'clean-me')
  assert.equal(existsSync(join(home, 'agy/conversations/clean-me.db')), false)
  assert.equal(existsSync(join(home, 'agy/conversations/clean-me.db-journal')), false)
  assert.equal(existsSync(join(home, 'agy/brain/clean-me/note.md')), false)
  assert.equal(existsSync(join(home, 'agy/annotations/clean-me.pbtxt')), false)
  assert.equal(existsSync(join(home, 'agy/conversations/keep-me.db-journal')), true)
  assert.equal(existsSync(join(home, 'agy/annotations/keep-me.pbtxt')), true)

  prepareHome(home, join(home, 'no-user-auth'))
  assert.equal(existsSync(join(home, 'agy/annotations/keep-me.pbtxt')), false)
  assert.equal(extractContextWindowMetadata(BLOB_512K)?.maxContextTokens, 512_000)
})
