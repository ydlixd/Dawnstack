import { BrowserWindow, clipboard, screen } from 'electron'
import path from 'node:path'
import type { WechatShareResult } from '@shared/types'
import { resolveIconPath } from '../window'
import {
  buildWechatShareText,
  findWeChatExecutable,
  launchWeChat,
  openWechatWindow,
  pasteAndSendWechat,
  probeWechatWindow,
  sleep
} from './wechat.service'

function escapeHtml(s: string): string {
  return s
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;')
}

function buildHelperHtml(title: string, content: string): string {
  const preview = content.length > 260 ? content.slice(0, 260) + '…' : content
  const safeTitle = escapeHtml(title || '分享内容')
  const safePreview = escapeHtml(preview)
  return `<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8" />
<title>微信转发 · Dawnstack</title>
<style>
  * { box-sizing: border-box; }
  html, body { margin: 0; height: 100%; background: #f3f7f6; color: #1f2530; font-family: "Microsoft YaHei UI", "PingFang SC", system-ui, sans-serif; }
  .wrap { height: 100%; padding: 16px 18px 14px; display: flex; flex-direction: column; gap: 10px; }
  .head { display: flex; align-items: center; gap: 10px; }
  .ico { width: 36px; height: 36px; border-radius: 10px; background: linear-gradient(135deg, #2be07a, #07c160); color: #fff; display: flex; align-items: center; justify-content: center; font-size: 18px; font-weight: 700; flex: none; }
  h1 { margin: 0; font-size: 15px; }
  .sub { font-size: 11px; color: #7b8494; margin-top: 2px; }
  .steps { background: #fff; border: 1px solid #dfe9e7; border-radius: 10px; padding: 9px 11px; font-size: 12px; line-height: 1.6; color: #394355; }
  .step { display: flex; gap: 6px; }
  .step b { color: #07a85a; flex: none; }
  .preview { flex: 1; min-height: 0; background: #fff; border: 1px dashed #c9dcd8; border-radius: 10px; padding: 9px 11px; overflow: auto; }
  .ptitle { font-size: 12px; font-weight: 700; margin-bottom: 3px; }
  .pbody { font-size: 11.5px; color: #5b6472; line-height: 1.55; white-space: pre-wrap; word-break: break-word; }
  .status { font-size: 11.5px; color: #5b6472; line-height: 1.5; min-height: 18px; }
  .status.ok { color: #078a4b; font-weight: 600; }
  .status.err { color: #d64545; }
  .foot { display: flex; justify-content: flex-end; gap: 8px; flex: none; }
  button { height: 32px; padding: 0 14px; border-radius: 8px; border: none; font-size: 12.5px; cursor: pointer; font-family: inherit; }
  button:disabled { opacity: 0.6; cursor: not-allowed; }
  .ghost { background: #e7efee; color: #394355; }
  .primary { background: #07c160; color: #fff; font-weight: 600; }
  .primary:hover:not(:disabled) { filter: brightness(0.96); }
</style>
</head>
<body>
  <div class="wrap">
    <div class="head">
      <div class="ico">微</div>
      <div>
        <h1>微信转发</h1>
        <div class="sub">第 2 步 / 共 2 步 · 内容已复制到剪贴板</div>
      </div>
    </div>
    <div class="steps">
      <div class="step"><b>1.</b><span>在已打开的微信左侧选择分享对象（好友 / 群聊）</span></div>
      <div class="step"><b>2.</b><span>点击下方“粘贴到微信并发送”，会自动粘贴到右侧输入框并发送</span></div>
    </div>
    <div class="preview">
      <div class="ptitle">${safeTitle}</div>
      <div class="pbody">${safePreview}</div>
    </div>
    <div class="status" id="status">选择分享对象后点击“粘贴到微信并发送”。</div>
    <div class="foot">
      <button class="ghost" id="btnCancelHelper">取消</button>
      <button class="primary" id="btnPasteSend">粘贴到微信并发送</button>
    </div>
  </div>
  <script>
    const $ = (id) => document.getElementById(id)
    async function invokeWx(channel, payload) {
      const r = await window.opc.invoke(channel, payload)
      if (r && r.ok) return r.data
      throw new Error((r && r.error && r.error.message) || '操作失败')
    }
    $('btnCancelHelper').onclick = async () => {
      try { await invokeWx('wechat:closeHelper', {}) } catch (e) {}
      try { window.close() } catch (e) {}
    }
    $('btnPasteSend').onclick = async () => {
      const btn = $('btnPasteSend')
      const status = $('status')
      btn.disabled = true
      btn.textContent = '正在粘贴并发送…'
      status.className = 'status'
      status.textContent = '正在激活微信并粘贴发送，请稍候…'
      try {
        const res = await invokeWx('wechat:pasteSend', {})
        if (res && res.ok) {
          status.className = 'status ok'
          status.textContent = '已发送到微信'
          btn.textContent = '已发送'
          setTimeout(async () => {
            try { await invokeWx('wechat:closeHelper', {}) } catch (e) {}
          }, 900)
        } else {
          status.className = 'status err'
          status.textContent = (res && res.error) || '发送失败，请确认已选择分享对象后重试'
          btn.disabled = false
          btn.textContent = '粘贴到微信并发送'
        }
      } catch (e) {
        status.className = 'status err'
        status.textContent = '发送失败：' + (e && e.message ? e.message : '未知错误')
        btn.disabled = false
        btn.textContent = '粘贴到微信并发送'
      }
    }
  </script>
</body>
</html>`
}

/**
 * 分享到微信编排：
 * 1. 复制内容到剪贴板，检测微信是否安装/已登录；未登录则返回 need_login 并打开登录窗口
 * 2. 已登录时直接调出微信主界面（聊天/转发窗口），并显示置顶的“微信转发”助手
 * 3. 用户在微信中选择分享对象后，助手点击“粘贴到微信并发送”完成粘贴与发送
 */
export class WechatShareService {
  private helper: BrowserWindow | null = null
  private lastTitle = ''
  private lastContent = ''
  private lastShareText = ''

  private result(status: WechatShareResult['status'], detected: boolean, launched: boolean, message?: string): WechatShareResult {
    return { status, copied: true, detected, launched, message }
  }

  private testMode(): boolean {
    return process.env.DAWNSTACK_NO_WECHAT_LAUNCH === '1'
  }

  async share(title: string | undefined, content: string): Promise<WechatShareResult> {
    const text = buildWechatShareText(title, content)
    await clipboard.writeText(text)
    this.lastTitle = String(title || '').trim()
    this.lastContent = String(content || '')
    this.lastShareText = text

    const exe = findWeChatExecutable()
    if (!exe) return this.result('not_installed', false, false, '未检测到本机微信')
    // 自动化冒烟模式下只验证复制/助手窗口，不激活真实微信窗口
    if (this.testMode()) {
      this.showHelper()
      return this.result('ready', true, false, '自动化模式')
    }

    let probe = await probeWechatWindow()
    let launched = false
    if (!probe.found) {
      launched = launchWeChat(exe)
      for (let i = 0; i < 10 && !probe.found; i++) {
        await sleep(500)
        probe = await probeWechatWindow()
      }
    }
    if (!probe.found) {
      return this.result('need_login', true, launched, '未找到微信窗口，请打开微信并登录')
    }
    const opened = await openWechatWindow()
    if (!opened.found) return this.result('need_login', true, launched, '未找到微信窗口，请打开微信并登录')
    if (opened.loggedIn) {
      this.showHelper()
      return this.result('ready', true, launched)
    }
    return this.result('need_login', true, launched, '微信未登录，请先扫码登录')
  }

  /** 等待登录期间轮询：登录成功后自动调出微信主界面与“微信转发”助手 */
  async pollLogin(): Promise<WechatShareResult> {
    if (!this.lastShareText) return this.result('not_installed', false, false)
    if (this.testMode()) return this.result('need_login', true, false, '自动化模式')
    const probe = await probeWechatWindow()
    if (!probe.found || !probe.loggedIn) return this.result('need_login', true, false)
    const opened = await openWechatWindow()
    if (!opened.loggedIn) return this.result('need_login', true, false)
    await clipboard.writeText(this.lastShareText)
    this.showHelper()
    return this.result('ready', true, false)
  }

  /** 手动重新打开微信（登录）窗口 */
  async openLogin(): Promise<WechatShareResult> {
    if (this.testMode()) return this.result('need_login', true, false, '自动化模式')
    const exe = findWeChatExecutable()
    if (!exe) return this.result('not_installed', false, false, '未检测到本机微信')
    let probe = await probeWechatWindow()
    let launched = false
    if (!probe.found) {
      launched = launchWeChat(exe)
      for (let i = 0; i < 10 && !probe.found; i++) {
        await sleep(500)
        probe = await probeWechatWindow()
      }
    }
    if (!probe.found) return this.result('need_login', true, launched, '未找到微信窗口，请手动打开微信')
    const opened = await openWechatWindow()
    if (opened.loggedIn && this.lastShareText) {
      await clipboard.writeText(this.lastShareText)
      this.showHelper()
      return this.result('ready', true, launched)
    }
    return this.result('need_login', true, launched)
  }

  async pasteSend(): Promise<{ ok: boolean; error?: string }> {
    if (!this.lastShareText) return { ok: false, error: '分享内容已失效，请重新从消息发起分享' }
    if (this.testMode()) return { ok: true }
    await clipboard.writeText(this.lastShareText)
    const r = await pasteAndSendWechat()
    if (!r.ok) return { ok: false, error: r.error || '发送失败，请确认微信已登录并选择分享对象后重试' }
    return { ok: true }
  }

  showHelper(): void {
    if (this.helper && !this.helper.isDestroyed()) {
      this.helper.close()
    }
    const area = screen.getPrimaryDisplay().workArea
    const win = new BrowserWindow({
      width: 430,
      height: 390,
      x: Math.max(area.x, area.x + area.width - 430 - 24),
      y: Math.max(area.y, area.y + area.height - 390 - 24),
      resizable: false,
      minimizable: false,
      maximizable: false,
      alwaysOnTop: true,
    title: '微信转发 · Dawnstack',
      icon: resolveIconPath(),
      backgroundColor: '#f3f7f6',
      webPreferences: {
        // add by ydlixd 2026-12-22: 安全修复 M-02。
        // 该窗口是 data:text/html（opaque origin），原先复用主 preload，
        // 会把全部 IPC 白名单暴露给页面内联脚本；改用只放行
        // wechat:pasteSend / wechat:closeHelper 的专用 preload。
        preload: path.join(__dirname, '../preload/wechat-helper.js'),
        contextIsolation: true,
        nodeIntegration: false,
        sandbox: true
      }
    })
    this.helper = win
    win.setAlwaysOnTop(true, 'floating')
    win.webContents.setWindowOpenHandler(() => ({ action: 'deny' }))
    win.on('closed', () => {
      if (this.helper === win) this.helper = null
    })
    const html = buildHelperHtml(this.lastTitle, this.lastContent)
    void win.loadURL('data:text/html;charset=utf-8,' + encodeURIComponent(html))
    win.once('ready-to-show', () => {
      // 不抢走微信窗口焦点：用户可直接在微信左侧选择分享对象
      win.showInactive()
    })
  }

  closeHelper(): void {
    if (this.helper && !this.helper.isDestroyed()) this.helper.close()
    this.helper = null
  }

  dispose(): void {
    this.closeHelper()
  }
}
