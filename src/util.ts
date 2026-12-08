import { createHash, randomBytes } from 'node:crypto'
import {
  chmodSync,
  readFileSync,
  renameSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs'
import { basename, dirname, join } from 'node:path'

export function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

export interface Deferred<T> {
  promise: Promise<T>
  resolve(value: T): void
  reject(error: Error): void
  settled: boolean
}

export function deferred<T>(): Deferred<T> {
  const { promise, resolve, reject } = Promise.withResolvers<T>()
  // Parked calls may be abandoned without anyone awaiting their rejection.
  promise.catch(() => undefined)
  const handle: Deferred<T> = {
    promise,
    settled: false,
    resolve: (value) => {
      if (handle.settled) return
      handle.settled = true
      resolve(value)
    },
    reject: (error) => {
      if (handle.settled) return
      handle.settled = true
      reject(error)
    },
  }
  return handle
}

export class AsyncQueue<T> {
  private readonly items: T[] = []
  private waiter: (() => void) | undefined

  push(item: T): void {
    this.items.push(item)
    const wake = this.waiter
    this.waiter = undefined
    wake?.()
  }

  get size(): number {
    return this.items.length
  }

  peek(): T | undefined {
    return this.items[0]
  }

  shift(): T | undefined {
    return this.items.shift()
  }

  async wait(signal?: AbortSignal, timeoutMs?: number): Promise<boolean> {
    if (signal?.aborted === true) return false
    if (this.items.length > 0) return true
    return new Promise<boolean>((resolve) => {
      let timer: ReturnType<typeof setTimeout> | undefined
      const finish = (value: boolean): void => {
        if (timer !== undefined) clearTimeout(timer)
        signal?.removeEventListener('abort', onAbort)
        if (this.waiter === wake) this.waiter = undefined
        resolve(value)
      }
      const wake = (): void => finish(true)
      const onAbort = (): void => finish(false)
      this.waiter = wake
      signal?.addEventListener('abort', onAbort, { once: true })
      if (timeoutMs !== undefined)
        timer = setTimeout(() => finish(this.items.length > 0), timeoutMs)
    })
  }
}

export class KeyedMutex {
  private readonly tails = new Map<string, Promise<void>>()

  async acquire(key: string, signal?: AbortSignal): Promise<() => void> {
    const previous = this.tails.get(key) ?? Promise.resolve()
    const { promise: current, resolve: release } = Promise.withResolvers<void>()
    const tail = previous.then(() => current)
    this.tails.set(key, tail)
    void tail.then(() => {
      if (this.tails.get(key) === tail) this.tails.delete(key)
    })
    try {
      await abortable(previous, signal)
      signal?.throwIfAborted()
      return release
    } catch (error) {
      release()
      throw error
    }
  }
}

export function digest(value: unknown): string {
  return createHash('sha256')
    .update(JSON.stringify(value))
    .digest('hex')
    .slice(0, 24)
}

export function atomicWriteFile(
  path: string,
  content: string | Uint8Array,
  options?: { mode?: number; ifChanged?: boolean },
): void {
  const existing = statSync(path, { throwIfNoEntry: false })
  if (existing !== undefined) {
    if (!existing.isFile()) throw new Error(`Refusing to overwrite non-file: ${path}`)
    if (options?.ifChanged === true) {
      const same =
        typeof content === 'string'
          ? readFileSync(path, 'utf8') === content
          : Buffer.compare(readFileSync(path), content) === 0
      if (same) return
    }
  }
  const tmpPath = join(
    dirname(path),
    `.${basename(path)}.${process.pid}.${randomBytes(6).toString('hex')}.tmp`,
  )
  const mode = options?.mode
  let created = false
  try {
    writeFileSync(tmpPath, content, { flag: 'wx', mode: mode ?? 0o666 })
    created = true
    if (mode !== undefined) {
      try {
        chmodSync(tmpPath, mode)
      } catch {
        // Mode bits are advisory on Windows.
      }
    }
    renameSync(tmpPath, path)
  } catch (error) {
    if (created) {
      try {
        unlinkSync(tmpPath)
      } catch {
        // Best-effort temp file cleanup.
      }
    }
    throw error
  }
}

export function abortable<T>(
  promise: Promise<T>,
  signal?: AbortSignal,
): Promise<T> {
  if (!signal) return promise
  return new Promise<T>((resolve, reject) => {
    const abort = () => reject(signal.reason)
    if (signal.aborted) abort()
    else signal.addEventListener('abort', abort, { once: true })
    promise.then(
      (value) => {
        signal.removeEventListener('abort', abort)
        resolve(value)
      },
      (error) => {
        signal.removeEventListener('abort', abort)
        reject(error)
      },
    )
  })
}
