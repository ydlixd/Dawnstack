/// <reference types="vite/client" />

export interface OpcBridge {
  invoke: <T = unknown>(channel: string, payload?: unknown) => Promise<T>
  on: <T = unknown>(event: string, handler: (payload: T) => void) => () => void
}

declare global {
  interface Window {
    opc: OpcBridge
  }
}
