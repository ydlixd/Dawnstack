/**
 * Electron 冒烟脚本：启动已构建的应用，等待首屏渲染并截图，然后退出。
 * 用法：npm run build && npm run smoke
 */
const { spawn } = require('node:child_process')
const path = require('node:path')
const fs = require('node:fs')

const electronPath = require('electron')
const outDir = process.env.QS_SMOKE_OUT_DIR || path.join(__dirname, '..', 'smoke-output')
const appDir = path.join(__dirname, '..')

const mainFile = path.join(appDir, 'out', 'main', 'index.js')
if (!fs.existsSync(mainFile)) {
  console.error('未找到构建产物 out/main/index.js，请先执行 npm run build')
  process.exit(1)
}
fs.mkdirSync(outDir, { recursive: true })
// 每次冒烟从全新用户数据开始，这样会生成新的随机首次登录口令；不要在源码里写死账号或口令。
fs.rmSync(path.join(outDir, 'userdata'), { recursive: true, force: true })

const child = spawn(electronPath, ['.'], {
  cwd: appDir,
  env: {
    ...process.env,
    QS_SMOKE_DIR: outDir,
    DAWNSTACK_DEMO: process.env.DAWNSTACK_DEMO || '1',
    DAWNSTACK_SIM_SPEED: '0.05',
    // 冒烟必须可重复：强制走内置模拟引擎，不依赖本机是否安装了真实 CLI 或外部额度。
    QS_SMOKE_FORCE_SIMULATE: process.env.QS_SMOKE_FORCE_SIMULATE || '1',
    QS_SMOKE_SCENARIO: process.env.QS_SMOKE_SCENARIO || '1',
    QS_SMOKE_CLOUD_URL: process.env.QS_SMOKE_CLOUD_URL || ''
  },
  stdio: 'inherit'
})

const timer = setTimeout(() => {
    console.error('[smoke] 超时，强制结束')
  try {
    child.kill()
  } catch {}
  if (process.platform === 'win32') {
    try {
      spawn('taskkill', ['/PID', String(child.pid), '/T', '/F'])
    } catch {}
  }
  process.exit(1)
}, 180000)

child.on('exit', (code) => {
  clearTimeout(timer)
  const shot = path.join(outDir, 'main.png')
  if (code !== 0) {
    console.error('[smoke] 冒烟失败（断言未通过或渲染异常），应用退出码：' + code)
    process.exit(code || 1)
  }
  if (fs.existsSync(shot)) {
    console.log('[smoke] 成功，截图：' + shot)
    process.exit(0)
  } else {
    console.error('[smoke] 未生成截图，退出码：' + code)
    process.exit(1)
  }
})
