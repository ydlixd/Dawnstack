/**
 * 端到端验收脚本：构建后启动 Electron，执行登录 → 会话 → 模式 → 环境检测 → 统计 → 用户退出全流程冒烟并校验关键输出。
 * 用法：npm run build && npm run test:e2e
 */
const { spawn } = require('node:child_process')
const path = require('node:path')
const fs = require('node:fs')

const appDir = path.resolve(__dirname, '..')
const electronPath = require('electron')
const outDir = path.join(appDir, 'smoke-output', 'e2e')
fs.rmSync(outDir, { recursive: true, force: true })
fs.mkdirSync(outDir, { recursive: true })

const child = spawn(electronPath, ['.'], {
  cwd: appDir,
  env: {
    ...process.env,
    QS_SMOKE_DIR: outDir,
    DAWNSTACK_DEMO: '1',
    DAWNSTACK_SIM_SPEED: '0.05',
    QS_SMOKE_FORCE_SIMULATE: process.env.QS_SMOKE_FORCE_SIMULATE || '1',
    DAWNSTACK_NO_WECHAT_LAUNCH: '1',
    QS_SMOKE_SCENARIO: '12'
  },
  stdio: ['ignore', 'pipe', 'pipe']
})
let out = ''
child.stdout.on('data', (d) => (out += d.toString()))
child.stderr.on('data', (d) => (out += d.toString()))
const timer = setTimeout(() => {
  console.error('[e2e] 超时，强制结束')
  try { child.kill() } catch {}
  process.exit(1)
}, 90000)
child.on('exit', (code) => {
  clearTimeout(timer)
  try {
    fs.writeFileSync(path.join(outDir, 'e2e.log'), out, 'utf8')
  } catch {
    // 日志写入失败不影响验收
  }
  const checks = [
    ['登录窗口与品牌信息', /\[smoke\] login window: .*hasLogo.*hasName.*hasLoginBtn/],
    ['登录后关闭登录窗口', /\[smoke\] windows after login: .*"count":1[\s\S]*"login":false/],
    ['新建会话引擎检测', /\[smoke\] new session agents: .*"count":20/],
  ['引擎预置模型与套餐额度说明', /\[smoke\] models page: .*"hasPresetInfo":true/],
    ['会话分组与排序', /\[smoke\] session groups: .*"headers":[1-9][\s\S]*session group collapse: .*"expanded":"false"[\s\S]*session group agent: .*"groups":\[[\s\S]*session sort: .*"text":"日期 ↑"/],
    ['高级设置界面缩放', /\[smoke\] advanced settings: .*"hasScale":true[\s\S]*"value":"100"[\s\S]*ui scale applied: .*"zoom":1\.1[\s\S]*ui scale restored: .*"zoom":1/],
    ['会话内容宽度', /\[smoke\] chat width: .*"maxWidth":"1180px"/],
    ['关于页安装包校验', /\[smoke\] about panel: .*"cls":"prov-panel dev\s*"[\s\S]*"message":"开发环境（未签发）"[\s\S]*"hasCopy":false[\s\S]*"head":false[\s\S]*"hasBrandMark":false[\s\S]*"hasDeveloper":false/],
    ['通知消息列表与详情', /\[smoke\] notify page: .*"title":"通知消息"[\s\S]*"items":[1-9]\d*[\s\S]*"detail":true[\s\S]*\[smoke\] notify detail: .*"title":"E2E 通知消息"[\s\S]*"body":"详情/],
    ['三档权限模式切换', /\[smoke\] mode picked: 仅可查看[\s\S]*\[smoke\] mode picked: 工作区内修改/],
    ['环境检测弹窗', /\[smoke\] env modal: .*"cols":2/],
    ['统计页与 Token', /\[smoke\] stats page: .*hasTokenTitle":true/],
    ['分栏视图', /\[smoke\] split view: .*panes: 2[\s\S]*\[smoke\] split closed: 1/],
    ['左下角用户与退出', /\[smoke\] user pop: .*已登录系统[\s\S]*\[smoke\] after logout: .*hasForm\\":true/]
  ]
  if (process.env.DAWNSTACK_E2E_LOCAL_RELEASE === '1') {
    checks.push(
      ['本地构建：发布版本页面与历史记录', /\[smoke\] release page: .*"title":"发布版本".*"hasForm":true.*"hasScopes":3.*"hasRemote":true/],
      ['本地构建：编排中的发布版本节点', /\[smoke\] release node: .*"cards":1.*"box":true.*"scopes":3.*"addBtn":true/]
    )
  } else {
    checks.push(['正式构建不含本地发布节点与页面且知识库节点已屏蔽', /\[smoke\] local-only absent: .*"nav":false.*"templates":6.*"modules":7/])
  }
  let failed = 0
  for (const [name, re] of checks) {
    const ok = re.test(out)
    console.log(`[e2e] ${ok ? 'PASS' : 'FAIL'} ${name}`)
    if (!ok) failed++
  }
  if (failed || code !== 0) {
    console.error('[e2e] 失败，最近输出：\n' + out.split(/\r?\n/).filter((l) => l.includes('[smoke]') || l.includes('Error')).slice(-20).join('\n'))
    process.exit(1)
  }
  console.log('[e2e] 全部通过')
})
