import type { IpcResult } from '@shared/types'

export async function call<T>(channel: string, payload?: unknown): Promise<T> {
  const res = await window.opc.invoke<IpcResult<T>>(channel, payload)
  if (res && typeof res === 'object' && 'ok' in res) {
    if (res.ok) return res.data
    const err = new Error(res.error.message) as Error & { code?: string }
    err.code = res.error.code
    throw err
  }
  return res as unknown as T
}

export function on<T = unknown>(event: string, handler: (payload: T) => void): () => void {
  return window.opc.on<T>(event, handler)
}

export function rawInvoke(channel: string, payload?: unknown): Promise<unknown> {
  return window.opc.invoke(channel, payload)
}
