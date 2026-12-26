import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { describe, expect, it } from 'vitest'
import { buildWechatShareText, findWeChatExecutable, launchWeChat, probeWechatWindow } from '@main/services/wechat.service'

describe('分享到微信', () => {
  it('分享文本包含标题与正文，空标题时只保留正文', () => {
    expect(buildWechatShareText('会话标题', '  今天的结论\r\n\r\n- 第一点  ')).toBe('会话标题\n\n今天的结论\n\n- 第一点')
    expect(buildWechatShareText('  ', '正文')).toBe('正文')
  })

  it('按 Program Files 路径查找微信可执行文件（兼容 Weixin.exe）', () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dawnstack-wechat-'))
    const exe = path.join(root, 'Tencent', 'Weixin', 'Weixin.exe')
    fs.mkdirSync(path.dirname(exe), { recursive: true })
    fs.writeFileSync(exe, '')
    expect(findWeChatExecutable({ ProgramFiles: root } as NodeJS.ProcessEnv)).toBe(exe)
  })

  it('自动化验证开关开启时不真正启动微信进程', () => {
    expect(launchWeChat('C:/not/exist/Weixin.exe', { DAWNSTACK_NO_WECHAT_LAUNCH: '1' } as NodeJS.ProcessEnv)).toBe(false)
    expect(launchWeChat('', {})).toBe(false)
  })

  it.runIf(process.platform === 'win32')('Windows 微信窗口探测脚本可正常返回状态', async () => {
    const probe = await probeWechatWindow()
    expect(typeof probe.found).toBe('boolean')
    expect(typeof probe.loggedIn).toBe('boolean')
  })
})
