import type { BrowserWindow } from 'electron'

/** 主进程向渲染层推送事件的统一出口 */
export interface Broadcaster {
  emit(channel: string, payload: unknown): void
}

export class WindowBroadcaster implements Broadcaster {
  private win: BrowserWindow | null = null

  attach(win: BrowserWindow): void {
    this.win = win
  }

  detach(): void {
    this.win = null
  }

  emit(channel: string, payload: unknown): void {
    if (this.win && !this.win.isDestroyed()) {
      this.win.webContents.send(channel, payload)
    }
  }
}
