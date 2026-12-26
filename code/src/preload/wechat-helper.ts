import { contextBridge, ipcRenderer } from 'electron'

/**
 * 微信转发助手窗口专用 preload。
 *
 * add by ydlixd 2026-12-22: 安全修复 M-02。
 *
 * 该窗口加载 `data:text/html` 页面（opaque origin，不受 session/CSP 隔离保护），
 * 原先复用主 preload，等于把主进程 IPC 白名单全量暴露给一个内联脚本页面：
 * 目前靠 buildHelperHtml 的 escapeHtml 挡住注入，一旦转义遗漏即直达全部 IPC 能力。
 * 这里改为按窗口收敛：仅放行助手窗口真正需要的 2 个通道。
 */
const ALLOWED_INVOKE = new Set(['wechat:pasteSend', 'wechat:closeHelper'])

const api = {
  invoke: (channel: string, payload?: unknown): Promise<unknown> => {
    if (!ALLOWED_INVOKE.has(channel)) {
      return Promise.reject(new Error(`未授权的 IPC 通道：${channel}`))
    }
    return ipcRenderer.invoke(channel, payload)
  },
  /** 助手窗口不需要订阅任何事件通道；保留空实现以兼容页面调用形态。 */
  on: (_event: string, _handler: (payload: unknown) => void): (() => void) => () => undefined
}

contextBridge.exposeInMainWorld('opc', api)
