import type { Readable, Writable } from 'node:stream'
import { isRecord } from './util.ts'

export interface JsonRpcErrorObject {
  code: number
  message: string
  data?: unknown
}

export class JsonRpcRemoteError extends Error {
  override readonly name = 'JsonRpcRemoteError'
  readonly method: string
  readonly rpc: JsonRpcErrorObject
  constructor(method: string, rpc: JsonRpcErrorObject) {
    super(`${method}: ${rpc.message}`)
    this.method = method
    this.rpc = rpc
  }
}

export class JsonRpcClosedError extends Error {
  override readonly name = 'JsonRpcClosedError'
}

export interface JsonRpcHandlers {
  onRequest(method: string, params: unknown): Promise<unknown> | unknown
  onNotification(method: string, params: unknown): void
  onClose?(error: Error): void
  onProtocolError?(detail: string): void
}

export interface JsonRpcRequestOptions {
  signal?: AbortSignal | undefined
  timeoutMs?: number | undefined
}

export const MAX_LINE_CHARS = 16 * 1024 * 1024

interface PendingRequest {
  method: string
  resolve(value: unknown): void
  reject(error: Error): void
}

export class JsonRpcPeer {
  private nextId = 1
  private readonly pending = new Map<number, PendingRequest>()
  private buffer = ''
  private closed: Error | undefined
  private readonly output: Writable
  private readonly handlers: JsonRpcHandlers

  constructor(input: Readable, output: Writable, handlers: JsonRpcHandlers) {
    this.output = output
    this.handlers = handlers
    input.setEncoding('utf8')
    input.on('data', (chunk: string) => this.onData(chunk))
    input.on('end', () => this.close(new JsonRpcClosedError('ACP stream ended')))
    input.on('error', (error: Error) => this.close(error))
    output.on('error', (error: Error) => this.close(error))
  }

  get isClosed(): boolean {
    return this.closed !== undefined
  }

  request<T = unknown>(
    method: string,
    params: unknown,
    options: JsonRpcRequestOptions = {},
  ): Promise<T> {
    if (this.closed !== undefined) {
      return Promise.reject(
        new JsonRpcClosedError(`${method}: transport closed (${this.closed.message})`),
      )
    }
    const id = this.nextId++
    return new Promise<T>((resolve, reject) => {
      let timer: ReturnType<typeof setTimeout> | undefined
      const cleanup = () => {
        if (timer !== undefined) clearTimeout(timer)
        options.signal?.removeEventListener('abort', onAbort)
      }
      const failPending = (error: Error) => {
        this.pending.delete(id)
        cleanup()
        reject(error)
      }
      const onAbort = () =>
        failPending(
          options.signal?.reason instanceof Error
            ? options.signal.reason
            : new Error(`${method}: aborted`),
        )
      this.pending.set(id, {
        method,
        resolve: (value) => {
          cleanup()
          resolve(value as T)
        },
        reject: (error) => {
          cleanup()
          reject(error)
        },
      })
      if (options.timeoutMs !== undefined && options.timeoutMs > 0) {
        timer = setTimeout(
          () => failPending(new Error(`${method}: no response within ${options.timeoutMs}ms`)),
          options.timeoutMs,
        )
      }
      if (options.signal?.aborted) return onAbort()
      options.signal?.addEventListener('abort', onAbort, { once: true })
      this.write({ jsonrpc: '2.0', id, method, params })
    })
  }

  notify(method: string, params: unknown): void {
    this.write({ jsonrpc: '2.0', method, params })
  }

  close(error: Error): void {
    if (this.closed !== undefined) return
    this.closed = error
    this.buffer = ''
    for (const [id, pending] of this.pending) {
      this.pending.delete(id)
      pending.reject(new JsonRpcClosedError(`${pending.method}: ${error.message}`))
    }
    this.handlers.onClose?.(error)
  }

  private write(message: unknown): void {
    if (this.closed !== undefined) return
    try {
      this.output.write(`${JSON.stringify(message)}\n`)
    } catch (error) {
      this.close(error instanceof Error ? error : new Error(String(error)))
    }
  }

  private overflow(): void {
    this.buffer = ''
    this.handlers.onProtocolError?.(`frame exceeded ${MAX_LINE_CHARS} character limit`)
    this.close(new JsonRpcClosedError('ACP frame exceeded 16 MiB limit'))
  }

  private onData(chunk: string): void {
    if (this.closed !== undefined) return
    this.buffer += chunk
    let start = 0
    for (let nl = this.buffer.indexOf('\n'); nl >= 0; nl = this.buffer.indexOf('\n', start)) {
      if (nl - start > MAX_LINE_CHARS) return this.overflow()
      const line = this.buffer.slice(start, nl).trim()
      start = nl + 1
      if (line.length > 0) this.onLine(line)
      if (this.closed !== undefined) {
        this.buffer = ''
        return
      }
    }
    if (this.buffer.length - start > MAX_LINE_CHARS) return this.overflow()
    if (start === this.buffer.length) this.buffer = ''
    else if (start > 0) {
      // Detach V8 SlicedString backing memory for retained partial frames.
      this.buffer = Buffer.from(this.buffer.slice(start), 'utf16le').toString('utf16le')
    }
  }

  private onLine(line: string): void {
    let message: Record<string, unknown>
    try {
      const parsed: unknown = JSON.parse(line)
      if (!isRecord(parsed)) throw new Error('not an object')
      message = parsed
    } catch {
      this.handlers.onProtocolError?.(`unparsable frame: ${line.slice(0, 200)}`)
      return
    }
    const method = typeof message.method === 'string' ? message.method : undefined
    const id = message.id
    if (method === undefined) {
      if (typeof id !== 'number') {
        this.handlers.onProtocolError?.(`response without numeric id: ${line.slice(0, 200)}`)
        return
      }
      const pending = this.pending.get(id)
      if (!pending) return
      this.pending.delete(id)
      if (message.error !== undefined) {
        if (!isRecord(message.error)) {
          this.handlers.onProtocolError?.(`invalid error response for id ${id}: ${line.slice(0, 200)}`)
          pending.reject(
            new JsonRpcRemoteError(pending.method, { code: -32603, message: 'invalid error response' }),
          )
          return
        }
        const rpc = message.error
        pending.reject(
          new JsonRpcRemoteError(pending.method, {
            code: typeof rpc.code === 'number' ? rpc.code : -32603,
            message: typeof rpc.message === 'string' ? rpc.message : 'unknown error',
            ...(rpc.data !== undefined ? { data: rpc.data } : {}),
          }),
        )
      } else {
        pending.resolve(message.result)
      }
      return
    }
    if (id === undefined || id === null) {
      try {
        this.handlers.onNotification(method, message.params)
      } catch (error) {
        this.handlers.onProtocolError?.(`notification handler for ${method} failed: ${String(error)}`)
      }
      return
    }
    void Promise.resolve()
      .then(() => this.handlers.onRequest(method, message.params))
      .then(
        (result) => this.write({ jsonrpc: '2.0', id, result: result ?? null }),
        (error: unknown) => {
          const rpc =
            error instanceof JsonRpcRemoteError
              ? error.rpc
              : { code: -32603, message: error instanceof Error ? error.message : String(error) }
          this.write({ jsonrpc: '2.0', id, error: rpc })
        },
      )
  }
}
