import { contextBridge, ipcRenderer } from 'electron'
import { IPC } from '../shared/ipc'

/**
 * 渲染层 → 主进程的唯一桥接。
 *
 * 安全约束：通道必须来自 IPC 常量表（白名单），不接受任意通道名。
 * - 请求通道（无前缀）：经 invoke 放行。
 * - 事件通道（evt: 前缀）：经 on 放行，避免订阅内部广播。
 *
 * 注意：preload 段未配置 @shared alias（见 electron.vite.config.ts），故使用相对路径。
 */
const ALL_CHANNELS = Object.values(IPC) as readonly string[]
const INVOKE_CHANNELS = new Set(ALL_CHANNELS.filter((c) => !c.startsWith('evt:')))
const EVENT_CHANNELS = new Set(ALL_CHANNELS.filter((c) => c.startsWith('evt:')))

const api = {
  invoke: (channel: string, payload?: unknown): Promise<unknown> => {
    if (!INVOKE_CHANNELS.has(channel)) {
      return Promise.reject(new Error(`未授权的 IPC 通道：${channel}`))
    }
    return ipcRenderer.invoke(channel, payload)
  },
  on: (event: string, handler: (payload: unknown) => void): (() => void) => {
    if (!EVENT_CHANNELS.has(event)) return () => undefined
    const wrapped = (_e: unknown, p: unknown): void => handler(p)
    ipcRenderer.on(event, wrapped)
    return () => {
      ipcRenderer.removeListener(event, wrapped)
    }
  }
}

contextBridge.exposeInMainWorld('opc', api)
