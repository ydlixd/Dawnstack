import { app, BrowserWindow, Notification, clipboard, dialog, ipcMain, safeStorage } from 'electron'
import path from 'node:path'
import dns from 'node:dns'
import fs from 'node:fs'
import { spawn } from 'node:child_process'
import log from 'electron-log/main'
import { AdapterRegistry } from './adapters/registry'
import { Db } from './storage/db'
import { MessageRepo, NotificationRepo, SessionRepo } from './storage/repositories'
import { WindowBroadcaster } from './services/broadcaster'
import { SettingsService, type SecretCodec } from './services/settings.service'
import { aesGcmDecrypt, aesGcmEncrypt, loadLocalSecretKey } from './utils/local-key'
import { NotificationService } from './services/notification.service'
import { SessionService } from './services/session.service'
import { MessageOrchestrator } from './services/orchestrator'
import { ExportService } from './services/export.service'
import { CloudService } from './services/cloud.service'
import { WorkflowService } from './services/workflow.service'
import { GroupChatService } from './services/group-chat.service'
import { BotService } from './services/bot.service'
import type { ReleaseService } from './services/release.service'
import { KnowledgeService } from './services/knowledge.service'
import { ProbeService } from './services/probe.service'
import { WechatShareService } from './services/wechat-share.service'
import { AgentInstallService, adoptDetectedPaths } from './services/agent-install.service'
import { provisionBundledEngines } from './services/engine-bundle.service'
import { UpdateService } from './services/update.service'
import { buildApplyUpdateScript, buildUpdateHelperCommand, buildUpdateLauncherVbs } from './services/update-apply.service'
import { DiagnosticsService, cleanupOldLogs } from './services/diagnostics.service'
import { seedDemoData } from './services/seed'
import { migrateBrandShortcuts } from './services/shortcut-brand.service'
import { ProvenanceService } from './services/provenance.service'
import { registerIpc } from './ipc/handlers'
import { AGENTS } from '@shared/agents'
import { DEFAULT_RUN_MODE, getRunMode } from '@shared/modes'
import { configureLocalAccounts } from './services/auth.service'
import { resolveNewSessionModel } from '@shared/models'
import { createLoginWindow, createMainWindow, resolveIconPath } from './window'
import { IPC } from '@shared/ipc'
import type { AuthUser, UpdateProgressPayload } from '@shared/types'
import { AppError } from '@shared/errors'
import { migrateLegacyAutoLogin } from './utils/legacy-userdata'
import { migrateLegacyModelSecrets } from './utils/legacy-model-secrets'

// 优先使用 IPv4 解析，避免部分网络 IPv6 不可达导致 GitHub API fetch failed
try {
  dns.setDefaultResultOrder('ipv4first')
} catch {
  // ignore
}

let cleanup: (() => Promise<void> | void) | null = null

if (process.env.QS_SMOKE_DIR) {
  // 冒烟测试使用独立数据目录，保证每次从干净状态启动
  app.setPath('userData', path.join(process.env.QS_SMOKE_DIR, 'userdata'))
}

const gotLock = app.requestSingleInstanceLock()
if (!gotLock) {
  app.quit()
} else {
  app.on('second-instance', () => {
    const win = require('electron').BrowserWindow.getAllWindows()[0]
    if (win) {
      if (win.isMinimized()) win.restore()
      win.focus()
    }
  })

  app.whenReady().then(start)
}

function makeSecretCodec(): SecretCodec {
  return {
    encrypt(text: string): string {
      try {
        if (safeStorage.isEncryptionAvailable()) return 'enc:' + safeStorage.encryptString(text).toString('base64')
      } catch {
        // 继续走本机密钥加密
      }
      // safeStorage 不可用（如 Linux 无 keyring）时改用本机随机密钥加密，不再落盘明文 base64
      return 'loc:' + aesGcmEncrypt(loadLocalSecretKey(app.getPath('userData')), text)
    },
    decrypt(text: string): string {
      if (text.startsWith('enc:')) return safeStorage.decryptString(Buffer.from(text.slice(4), 'base64'))
      if (text.startsWith('loc:')) {
        const plain = aesGcmDecrypt(loadLocalSecretKey(app.getPath('userData')), text.slice(4))
        if (plain === null) throw new Error('本机密钥无法解密该凭据')
        return plain
      }
      // 遗留兼容：历史 b64: 明文等价数据，仅读不写
      if (text.startsWith('b64:')) return Buffer.from(text.slice(4), 'base64').toString('utf8')
      return text
    }
  }
}

function copyLegacyUserData(src: string, dest: string): void {
  const skipNames = new Set([
    'lockfile',
    'DevToolsActivePort',
    'auto-login.json',
    'Cache',
    'Code Cache',
    'GPUCache',
    'DawnGraphiteCache',
    'DawnWebGPUCache',
    'updates'
  ])
  fs.mkdirSync(dest, { recursive: true })
  for (const entry of fs.readdirSync(src, { withFileTypes: true })) {
    if (skipNames.has(entry.name)) continue
    const from = path.join(src, entry.name)
    const to = path.join(dest, entry.name)
    if (entry.isDirectory()) {
      copyLegacyUserData(from, to)
    } else if (entry.isFile()) {
      if (fs.existsSync(to)) continue
      fs.copyFileSync(from, to)
    }
  }
}

/**
 * 兼容旧版 qianshou 数据目录：首次以 dawnstack 名称启动时，把 %APPDATA%/qianshou 下的
 * 账号、会话库、工作流、配置和引擎数据复制到新的 userData 目录。
 */
function migrateLegacyUserData(): void {
  if (process.env.QS_SMOKE_DIR) return
  const userData = app.getPath('userData')
  const legacyDir = path.join(app.getPath('appData'), 'qianshou')
  if (path.resolve(legacyDir).toLowerCase() === path.resolve(userData).toLowerCase()) return
  if (fs.existsSync(legacyDir)) migrateLegacyAutoLogin(legacyDir, userData)
  if (!fs.existsSync(legacyDir)) return
  const marker = path.join(userData, '.legacy-qianshou-migrated')
  if (fs.existsSync(marker)) return
  const newDb = path.join(userData, 'data', 'dawnstack.db')
  const newConfig = path.join(userData, 'config.json')
  if (fs.existsSync(newDb) || fs.existsSync(newConfig)) {
    try {
      fs.mkdirSync(userData, { recursive: true })
      fs.writeFileSync(marker, new Date().toISOString(), 'utf8')
    } catch {
      // ignore
    }
    return
  }
  try {
    copyLegacyUserData(legacyDir, userData)
    const renames: [string, string][] = [
      ['qianshou.db', 'dawnstack.db'],
      ['qianshou.db-wal', 'dawnstack.db-wal'],
      ['qianshou.db-shm', 'dawnstack.db-shm']
    ]
    for (const [fromName, toName] of renames) {
      const from = path.join(userData, 'data', fromName)
      const to = path.join(userData, 'data', toName)
      if (fs.existsSync(from) && !fs.existsSync(to)) fs.renameSync(from, to)
    }
    const oldLog = path.join(userData, 'logs', 'qianshou.log')
    const newLog = path.join(userData, 'logs', 'dawnstack.log')
    if (fs.existsSync(oldLog) && !fs.existsSync(newLog)) fs.renameSync(oldLog, newLog)
    fs.mkdirSync(userData, { recursive: true })
    fs.writeFileSync(marker, new Date().toISOString(), 'utf8')
    console.log('[migrate] legacy userData copied from', legacyDir, 'to', userData)
  } catch (e) {
    console.error('[migrate] legacy userData migration failed', e)
  }
}

async function start(): Promise<void> {
  const demoDefault = process.env.DAWNSTACK_DEMO !== '0'
  migrateLegacyUserData()
  const userData = app.getPath('userData')
  // 冒烟测试使用完全隔离的目录；全新目录会生成随机初始口令并写入 first-login.txt。
  configureLocalAccounts(
    userData,
    process.env.QS_SMOKE_DIR ? path.join(process.env.QS_SMOKE_DIR, 'common-data') : undefined
  )
  const dataDir = path.join(userData, 'data')

  // ---- 日志 ----
  const logDir = path.join(userData, 'logs')
  fs.mkdirSync(logDir, { recursive: true })
  log.initialize()
  log.transports.file.resolvePathFn = () => path.join(logDir, 'dawnstack.log')
  log.transports.file.maxSize = 5 * 1024 * 1024
  log.transports.console.level = 'info'
  log.errorHandler.startCatching({ showDialog: false })
  const firstLoginFile = path.join(userData, 'first-login.txt')
  if (fs.existsSync(firstLoginFile)) {
    const hint = '首次登录凭据已生成，请读取该文件中的用户名与初始口令；首次成功登录后文件会自动删除。'
    console.log('[auth]', hint, firstLoginFile)
    log.info('[auth]', hint, firstLoginFile)
  }

  // 旧 qianshou 的安全存储主密钥与新数据目录不同，先迁移自定义大模型 API Key，避免保存/测试失败
  const secretCodec = makeSecretCodec()
  if (!process.env.QS_SMOKE_DIR) {
    const legacyDir = path.join(app.getPath('appData'), 'qianshou')
    if (path.resolve(legacyDir).toLowerCase() !== path.resolve(userData).toLowerCase() && fs.existsSync(legacyDir)) {
      try {
        const result = migrateLegacyModelSecrets({
          userDataDir: userData,
          legacyDir,
          currentDecrypt: (stored) => {
            try {
              const plain = secretCodec.decrypt(stored)
              return plain ? plain : null
            } catch {
              return null
            }
          },
          currentEncrypt: (plain) => secretCodec.encrypt(plain),
          logger: (message) => log.info('[migrate]', message)
        })
        if (!result.skipped) log.info('[migrate] model secrets:', JSON.stringify(result))
      } catch (e) {
        log.warn('[migrate] model secrets migration failed', e)
      }
    }
  }

  // ---- 存储 ----
  const db = new Db(path.join(dataDir, 'dawnstack.db'))
  await db.open()
  // 当前本地登录账号：用于新建会话归属与统计节点隔离（登录成功/自动登录时更新）。
  let currentUser: AuthUser | null = null
  const sessionRepo = new SessionRepo(db)
  const messageRepo = new MessageRepo(db)
  const notificationRepo = new NotificationRepo(db)
  messageRepo.markRunningInterrupted()

  // ---- 基础设施 ----
  const bus = new WindowBroadcaster()
  const settings = new SettingsService(userData, demoDefault, secretCodec)
  const provenance = new ProvenanceService({
    packaged: app.isPackaged,
    version: app.getVersion(),
    resourcesPath: process.resourcesPath
  })
  void provenance.get().then((info) => {
    log.info('[provenance]', JSON.stringify({ status: info.status, code: info.code, reason: info.reason || '' }))
    if (info.status === 'invalid') {
      try {
        notifications.push(
          'err',
          info.message,
          `安装包来源校验未通过。\n版本：${info.installedVersion}\n构建标识：${info.code || '（无法读取）'}\n原因：${info.reason || '未知'}\n请从项目发布页重新下载安装包。`
        )
      } catch {
        // 通知失败不影响启动
      }
    }
  })
  if (
    app.isPackaged &&
    process.platform === 'win32' &&
    (!process.env.QS_SMOKE_DIR || process.env.DAWNSTACK_SHORTCUT_DIRS)
  ) {
    try {
      migrateBrandShortcuts((msg) => log.info('[shortcut]', msg))
    } catch (e) {
      log.warn('[shortcut] 快捷方式品牌迁移失败', e)
    }
  }
  const notifications = new NotificationService(notificationRepo, bus)
  notifications.list().slice(0, 2).forEach(() => undefined)
  const sessions = new SessionService(sessionRepo, messageRepo, bus, () => currentUser?.username)
  cleanupOldLogs(logDir, settings.get().logRetentionDays)

  const registry = new AdapterRegistry({
    demoMode: settings.get().demoMode,
    // 会话界面冒烟可显式强制模拟引擎，避免本机已安装 CLI 造成网络/耗时不确定性。
    forceSimulate: Boolean(process.env.QS_SMOKE_DIR && process.env.QS_SMOKE_FORCE_SIMULATE === '1'),
    customPaths: settings.get().customAgentPaths,
    simulateSpeed: process.env.DAWNSTACK_SIM_SPEED ? Number(process.env.DAWNSTACK_SIM_SPEED) : undefined,
    onStatusChange: (status) => bus.emit(IPC.evtAgentStatus, status),
    getCustomModels: () => settings.get().customModels,
    requestApproval: async (request) => {
      const win = BrowserWindow.getFocusedWindow() || BrowserWindow.getAllWindows()[0]
      const detail = [
        `操作：${request.tool}`,
        `当前权限：${getRunMode(request.currentMode).name}`,
        `申请权限：${getRunMode(request.requestedMode).name}`,
        `理由：${request.justification}`,
        '',
        '批准后仅本次工具调用生效，不会更改会话的权限模式。'
      ].join('\n')
      const options = {
        type: 'warning' as const,
        title: '权限确认',
        message: '是否允许本次申请更高权限？',
        detail,
        buttons: ['拒绝', '允许本次'],
        defaultId: 0,
        cancelId: 0,
        noLink: true
      }
      const result = win ? await dialog.showMessageBox(win, options) : await dialog.showMessageBox(options)
      return result.response === 1
    }
  })
  if (process.env.QS_SMOKE_DIR) {
    console.log('[smoke] force simulate:', process.env.QS_SMOKE_FORCE_SIMULATE === '1', 'speed:', process.env.DAWNSTACK_SIM_SPEED || 'default')
  }
  await registry.healthCheck()
  if (process.env.QS_SMOKE_DIR) {
    console.log('[smoke] engines detected:', registry.getStatus('opencode').simulated ? 'simulated' : registry.getStatus('opencode').online ? 'real' : 'offline')
  }
  // 启动时自动检测本机已安装的引擎并自动写入路径配置
  adoptDetectedPaths(settings, registry)
  // 安装包内预置引擎：本机尚未安装的引擎在后台自动解压到指定目录，登录前等待准备完成
  const bundlePromise = provisionBundledEngines({
    settings,
    registry,
    fallbackBaseDir: path.join(userData, 'engines'),
    onProgress: (msg) => log.info('[bundle]', msg)
  })
    .then((res) => {
      if (!res.skipped) {
        log.info('[bundle] provisioned:', JSON.stringify({ extracted: res.extracted.length, failed: res.failed }))
      }
      return res
    })
    .catch((e) => {
      log.error('[bundle] provision failed', e)
      return { extracted: [], failed: [e instanceof Error ? e.message : String(e)], skipped: false }
    })
  registry.startPeriodicCheck(30000)

  if (settings.get().demoMode) seedDemoData(sessionRepo, messageRepo)
  if (notifications.list().length === 0) {
    notifications.push('info', settings.get().demoMode ? '欢迎使用 Dawnstack（演示模式）' : '欢迎使用 Dawnstack')
  }

  const orchestrator = new MessageOrchestrator(registry, sessions, messageRepo, notifications, bus)
  const groupChat = new GroupChatService(db, registry, settings, bus)
  const exporter = new ExportService(dataDir, (id) => sessions.get(id), (id) => messageRepo.listAllBySession(id))
  const cloud = new CloudService(settings, userData, sessionRepo, messageRepo, bus, () => currentUser?.username)
  // 发布版本能力只编入本地开发/本地安装构建；正式安装包与增量包不包含该服务和页面。
  let release: ReleaseService | undefined
  if (__DAWNSTACK_LOCAL_RELEASE__) {
    const { ReleaseService: LocalReleaseService } = await import('./services/release.service')
    release = new LocalReleaseService(userData, bus)
  }
  const workflow = new WorkflowService(
    userData,
    sessions,
    orchestrator,
    messageRepo,
    bus,
    (agentKey) => resolveNewSessionModel(settings.get(), agentKey),
    (title) => {
      notifications.push('info', title)
    },
    release
  )
  const bot = new BotService(userData, workflow, registry, settings, bus)
  const knowledge = new KnowledgeService(db)
  const probe = new ProbeService(registry)
  const wechat = new WechatShareService()
  const installer = new AgentInstallService(settings, registry)
  const update = new UpdateService(settings, userData, app.getVersion())
  const diagnostics = new DiagnosticsService({
    logDir,
    outDir: path.join(userData, 'diagnostics'),
    appVersion: app.getVersion(),
    getSettings: () => settings.get(),
    getStatuses: () => registry.getAllStatuses(),
    getCounts: () => ({ sessions: sessions.list().length, messages: messageRepo.countAll ? messageRepo.countAll() : 0 })
  })

  // 系统通知
  const unsubNotify = (payload: unknown): void => {
    try {
      const p = payload as { item: { type: string; title: string } }
      if (!settings.get().notifyOnComplete || !Notification.isSupported()) return
      const n = new Notification({ title: 'Dawnstack', body: p.item.title, icon: resolveIconPath() })
      n.show()
    } catch {
      // ignore
    }
  }
  const originalEmit = bus.emit.bind(bus)
  bus.emit = (channel: string, payload: unknown): void => {
    originalEmit(channel, payload)
    if (channel === IPC.evtNotifyNew) unsubNotify(payload)
  }
  void unsubNotify

  // ---- 窗口：先显示登录窗口，登录成功后再创建主窗口 ----
  let mainWin: BrowserWindow | null = null
  let loginWin: BrowserWindow | null = null

  const autoLoginFile = path.join(userData, 'auto-login.json')

  const writeAutoLogin = (account: AuthUser): void => {
    fs.mkdirSync(userData, { recursive: true })
    fs.writeFileSync(
      autoLoginFile,
      JSON.stringify({ username: account.username, displayName: account.displayName, createdAt: Date.now() }),
      'utf8'
    )
  }

  const consumeAutoLogin = (): AuthUser | null => {
    try {
      if (!fs.existsSync(autoLoginFile)) return null
      const raw = JSON.parse(fs.readFileSync(autoLoginFile, 'utf8')) as {
        username?: unknown
        displayName?: unknown
        createdAt?: unknown
      }
      try {
        fs.unlinkSync(autoLoginFile)
      } catch {
        // ignore
      }
      const createdAt = typeof raw.createdAt === 'number' ? raw.createdAt : 0
      const username = typeof raw.username === 'string' ? raw.username.trim() : ''
      if (!username || Date.now() - createdAt > 10 * 60 * 1000) return null
      return {
        username,
        displayName: typeof raw.displayName === 'string' && raw.displayName.trim() ? raw.displayName.trim() : '系统管理员'
      }
    } catch {
      try {
        fs.unlinkSync(autoLoginFile)
      } catch {
        // ignore
      }
      return null
    }
  }

  const emitUpdateProgress = (payload: UpdateProgressPayload): void => {
    for (const w of [loginWin, mainWin]) {
      if (w && !w.isDestroyed()) {
        try {
          w.webContents.send(IPC.evtUpdateProgress, payload)
        } catch {
          // ignore
        }
      }
    }
  }

  const resolveUpdateExtractor = (): string | null => {
    const candidates = [
      path.join(process.resourcesPath || '', 'engine-bundles', '7za.exe'),
      path.join(__dirname, '../../engine-bundles/7za.exe'),
      path.join(__dirname, '../../../engine-bundles/7za.exe')
    ]
    return candidates.find((p) => p && fs.existsSync(p)) || null
  }

  const formatMB = (bytes: number): string => `${(bytes / 1024 / 1024).toFixed(1)} MB`

  const openLoginWindow = (withSmoke: boolean): BrowserWindow => {
    const lw = createLoginWindow(settings.get().uiScale)
    loginWin = lw
    lw.on('closed', () => {
      if (loginWin === lw) loginWin = null
    })
    if (withSmoke) setupLoginSmoke(lw)
    return lw
  }

  const logoutToLogin = (): void => {
    currentUser = null
    openLoginWindow(false)
    if (mainWin && !mainWin.isDestroyed()) {
      const old = mainWin
      mainWin = null
      bus.detach()
      old.close()
    }
  }

  const closeLoginWindows = (): void => {
    for (const w of BrowserWindow.getAllWindows()) {
      if (w.isDestroyed()) continue
      try {
        if (w === loginWin || w.webContents.getURL().includes('login=1')) w.close()
      } catch {
        // 忽略关闭过程中的异常
      }
    }
  }

  const openMainWindow = (): void => {
    if (mainWin && !mainWin.isDestroyed()) {
      mainWin.show()
      mainWin.focus()
      closeLoginWindows()
      return
    }
    const win = createMainWindow(settings.get().uiScale, update.feedUrl())
    mainWin = win
    bus.attach(win)
    win.on('closed', () => {
      mainWin = null
    })
    win.once('ready-to-show', closeLoginWindows)
    win.once('show', closeLoginWindows)
    const closeLoginTimer = setTimeout(closeLoginWindows, 3000)
    win.once('closed', () => clearTimeout(closeLoginTimer))
    setupSmoke(win)
  }

  /**
   * 登录阶段自动更新：检查服务端版本 -> 下载增量包并展示进度 -> 解压校验 -> 重启助手应用补丁 -> 自动登录进入系统。
   * 返回 continue 表示无需更新/未发现更新，可继续打开主窗口；restarting 表示已安排重启应用。
   */
  const runLoginUpdateFlow = async (account: AuthUser): Promise<'continue' | 'restarting'> => {
    const progress = (payload: UpdateProgressPayload): void => emitUpdateProgress(payload)
    let version = ''
    let autoLoginWritten = false
    let fullDownloadUrl = ''
    try {
      progress({ phase: 'checking', message: '正在检查服务端版本…', percent: 5 })
      const res = await update.check()
      fullDownloadUrl = res.fullUrl || ''
      if (res.latestVersion) version = res.latestVersion
      if (
        res.status === 'error' &&
        res.message &&
        (res.message.includes('增量更新包') || res.message.includes('完整安装包') || !!res.latestVersion)
      ) {
        throw new AppError('UPDATE_FAILED', res.message)
      }
      if (res.status === 'error') log.warn('[update] 登录时检查更新失败:', res.message)
      if (res.status !== 'available' || !res.latestVersion) {
        progress({
          phase: 'latest',
          version: res.latestVersion,
          message: res.status === 'latest' ? `当前已是最新版本 v${res.currentVersion}，正在进入系统…` : '正在进入系统…',
          percent: 100
        })
        return 'continue'
      }
      version = res.latestVersion
      progress({ phase: 'available', version, message: `发现新版本 v${version}，准备自动更新…`, percent: 8 })
      if (res.type !== 'incremental') {
        throw new AppError('UPDATE_FAILED', `服务端返回的是全量更新包，当前仅支持增量更新，请下载完整安装包升级到 v${version}`)
      }
      progress({ phase: 'downloading', version, message: `正在下载增量更新包 v${version}…`, percent: 10 })
      const downloadStartedAt = Date.now()
      const dl = await update.download({
        onProgress: (p) => {
          const elapsedSec = Math.max(0.1, (Date.now() - downloadStartedAt) / 1000)
          const speed = p.transferred > 0 ? p.transferred / elapsedSec : 0
          const speedText = speed > 0 ? ` · ${formatMB(speed)}/s` : ''
          const detail = p.total > 0 ? `（${formatMB(p.transferred)} / ${formatMB(p.total)}${speedText}）` : ''
          progress({
            phase: 'downloading',
            version,
            message: `正在下载增量更新包 v${version}${detail}`,
            percent: Math.round(10 + (p.percent / 100) * 80),
            transferred: p.transferred,
            total: p.total
          })
        }
      })
      if (!dl.ok || !dl.path) {
        throw new AppError('UPDATE_FAILED', `增量更新包下载失败：${dl.message || '未知错误'}`)
      }
      progress({ phase: 'verifying', version, message: '增量更新包已下载，SHA-256 校验通过', percent: 91 })
      const extractor = resolveUpdateExtractor()
      if (!extractor) throw new AppError('UPDATE_FAILED', '缺少更新解压工具（7za.exe），无法应用增量更新')
      progress({ phase: 'preparing', version, message: '正在解压并逐文件校验更新内容…', percent: 94 })
      const prepared = await update.prepareIncremental(dl.path, extractor)
      if (!prepared.ok || !prepared.stageDir || !prepared.files) {
        throw new AppError('UPDATE_FAILED', `增量更新包校验失败：${prepared.message || '未知错误'}`)
      }
      writeAutoLogin(account)
      autoLoginWritten = true
      const installRoot = path.dirname(process.resourcesPath)
      const updatesDir = path.join(userData, 'updates')
      fs.mkdirSync(updatesDir, { recursive: true })
      const scriptPath = path.join(updatesDir, 'apply-update.ps1')
      const logPath = path.join(updatesDir, 'apply-update.log')
      fs.writeFileSync(
        scriptPath,
        buildApplyUpdateScript({
          waitPid: process.pid,
          stageDir: prepared.stageDir,
          installRoot,
          files: prepared.files,
          deleted: prepared.deleted || [],
          executablePath: process.execPath,
          logPath
        }),
        'utf8'
      )
      const powershell = path.join(
        process.env.SystemRoot || 'C:\\Windows',
        'System32',
        'WindowsPowerShell',
        'v1.0',
        'powershell.exe'
      )
      if (!fs.existsSync(powershell)) throw new AppError('UPDATE_FAILED', '未找到系统 PowerShell，无法应用更新')
      const launcherPath = path.join(updatesDir, 'launch-update.vbs')
      fs.writeFileSync(launcherPath, buildUpdateLauncherVbs(), 'utf8')
      progress({ phase: 'applying', version, message: '更新文件已校验通过，正在应用更新并重启…', percent: 98 })
      const launch = buildUpdateHelperCommand({ powershellPath: powershell, scriptPath, launcherPath })
      const helper = spawn(launch.command, launch.args, { detached: true, stdio: 'ignore', windowsHide: true })
      // 等待 cmd 启动器退出：退出码为 0 说明 start 已成功创建独立的更新助手进程。
      // 不能只等 250ms，否则启动失败会被误判为成功，主进程退出后无任何进程完成更新。
      const helperFailure = await new Promise<string | null>((resolve) => {
        const timer = setTimeout(() => resolve('启动更新助手超时'), 15000)
        helper.once('error', (e) => {
          clearTimeout(timer)
          resolve(e.message)
        })
        helper.once('exit', (code, signal) => {
          clearTimeout(timer)
          resolve(code === 0 ? null : `启动器退出码 ${code ?? signal ?? '未知'}`)
        })
      })
      // 防止后续迟到的 error 事件触发未处理异常；助手启动成功后不再关心其输出
      helper.on('error', () => undefined)
      helper.unref()
      if (helperFailure) throw new AppError('UPDATE_FAILED', `启动更新助手失败：${helperFailure}`)
      progress({ phase: 'restarting', version, message: '更新完成，正在重启并进入系统…', percent: 100 })
      setTimeout(() => {
        app.quit()
      }, 900)
      return 'restarting'
    } catch (e) {
      if (autoLoginWritten) {
        try {
          fs.unlinkSync(autoLoginFile)
        } catch {
          // ignore
        }
      }
      const raw = e instanceof Error ? e.message : String(e)
      const message = raw.startsWith('自动更新失败') ? raw : `自动更新失败：${raw}`
      log.error('[update] 登录自动更新失败:', message)
      progress({
        phase: 'error',
        version: version || undefined,
        message,
        percent: 100,
        ...(fullDownloadUrl ? { fullDownloadUrl } : {})
      })
      throw new AppError('UPDATE_FAILED', message)
    }
  }

  registerIpc({
    registry,
    sessions,
    orchestrator,
    groupChat,
    notifications,
    settings,
    exporter,
    cloud,
    workflow,
    bot,
    release,
    knowledge,
    probe,
    wechat,
    installer,
    update,
    diagnostics,
    provenance,
    messages: messageRepo,
    onLoginSuccess: async (account, opts) => {
      const shouldAutoUpdate =
        !opts?.skipUpdate &&
        !process.env.QS_SMOKE_DIR &&
        app.isPackaged &&
        process.platform === 'win32' &&
        settings.get().autoCheckUpdate &&
        !!update.feedUrl()
      if (shouldAutoUpdate) {
        const outcome = await runLoginUpdateFlow(account)
        if (outcome === 'restarting') return
      }
      currentUser = account
      sessions.claimLegacySessions(account.username)
      await bundlePromise
      openMainWindow()
    },
    onRememberLogin: (username, password) => {
      saveRememberedLogin(username, password)
    },
    onForgetRememberedLogin: () => {
      clearRememberedLogin()
    },
    onLogout: () => {
      setImmediate(() => logoutToLogin())
    },
    onSettingsChanged: (next) => {
      if (mainWin && !mainWin.isDestroyed()) {
        mainWin.webContents.setZoomFactor(Math.min(1.3, Math.max(0.8, Number(next.uiScale) || 1)))
      }
    },
    getCurrentUser: () => currentUser,
    getWindow: () => mainWin || loginWin
  })

  // ---- 记住密码：仅在本机用 Electron safeStorage（Windows DPAPI / macOS 钥匙串）加密保存，绝不写入日志或仓库 ----
  const rememberedLoginFile = path.join(userData, 'remembered-login.json')
  const clearRememberedLogin = (): void => {
    try {
      if (fs.existsSync(rememberedLoginFile)) fs.unlinkSync(rememberedLoginFile)
    } catch {
      // ignore
    }
  }
  const readRememberedLogin = (): { username: string; password: string } | null => {
    try {
      if (!fs.existsSync(rememberedLoginFile)) return null
      if (!safeStorage.isEncryptionAvailable()) return null
      const raw = JSON.parse(fs.readFileSync(rememberedLoginFile, 'utf8')) as { username?: unknown; secret?: unknown }
      const username = typeof raw.username === 'string' ? raw.username.trim() : ''
      const secret = typeof raw.secret === 'string' ? raw.secret : ''
      if (!username || !secret) return null
      const password = safeStorage.decryptString(Buffer.from(secret, 'base64'))
      return password ? { username, password } : null
    } catch {
      clearRememberedLogin()
      return null
    }
  }
  const localResult = async <T>(fn: () => T | Promise<T>): Promise<{ ok: true; data: T } | { ok: false; error: { code: string; message: string } }> => {
    try {
      return { ok: true, data: await fn() }
    } catch (err) {
      return { ok: false, error: { code: 'INVALID_INPUT', message: err instanceof Error ? err.message : String(err) } }
    }
  }
  /**
   * 记住的明文账号密码只给登录窗口自动填充使用。
   * 主窗口（登录后）使用同一份 preload，因此必须在主进程按 sender 再校验一次，
   * 防止主窗口中的脚本通过 IPC 读出凭据。
   */
  const isLoginWindowSender = (sender: Electron.WebContents): boolean =>
    !!loginWin && !loginWin.isDestroyed() && sender === loginWin.webContents
  const forbiddenSender = { ok: false as const, error: { code: 'FORBIDDEN', message: '仅登录窗口可执行该操作' } }
  ipcMain.handle(IPC.authGetRemembered, (event) => {
    if (!isLoginWindowSender(event.sender)) return forbiddenSender
    return localResult(() => readRememberedLogin())
  })
  const saveRememberedLogin = (usernameRaw: string, password: string): boolean => {
    const username = String(usernameRaw || '').trim()
    if (!username || !password) {
      clearRememberedLogin()
      return false
    }
    if (!safeStorage.isEncryptionAvailable()) return false
    try {
      fs.mkdirSync(userData, { recursive: true })
      const secret = safeStorage.encryptString(password).toString('base64')
      fs.writeFileSync(
        rememberedLoginFile,
        JSON.stringify({ version: 1, username, secret, updatedAt: Date.now() }),
        'utf8'
      )
      return true
    } catch {
      return false
    }
  }
  ipcMain.handle(IPC.authClearRemembered, (event) => {
    if (!isLoginWindowSender(event.sender)) return forbiddenSender
    return localResult(() => {
      clearRememberedLogin()
      return { saved: false }
    })
  })

  // ---- 退出清理 ----
  cloud.startAutoSync(Number(process.env.DAWNSTACK_AUTO_SYNC_MS || 30000))
  workflow.startScheduler()

  cleanup = async (): Promise<void> => {
    bot.dispose()
    workflow.stopScheduler()
    cloud.stopAutoSync()
    wechat.dispose()
    registry.stopPeriodicCheck()
    await orchestrator.stopAll()
    db.close()
  }
  app.on('before-quit', () => {
    if (cleanup) {
      void cleanup()
      cleanup = null
    }
  })

  // ---- 冒烟截图（用于自动化验证，不影响正常使用） ----
  function setupSmoke(win: BrowserWindow): void {
    const smokeDir = process.env.QS_SMOKE_DIR
    if (!smokeDir) return
    win.webContents.once('did-finish-load', async () => {
      const wait = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms))
      const shot = async (name: string): Promise<void> => {
        const img = await win.webContents.capturePage()
        fs.writeFileSync(path.join(smokeDir, name), img.toPNG())
      }
      const js = (code: string): Promise<unknown> => win.webContents.executeJavaScript(code, true)
      // 真实断言机制：任一断言不成立时记录 FAILED 并以非零退出码结束冒烟流程。
      const smokeFailures: string[] = []
      const assertSmoke = (label: string, passed: boolean, detail: unknown): void => {
        if (passed) {
          console.log('[smoke] assert ok:', label, JSON.stringify(detail))
          return
        }
        smokeFailures.push(label)
        console.error('[smoke] ASSERT FAILED:', label, JSON.stringify(detail))
      }
      const reportSmokeFailures = (): void => {
        if (smokeFailures.length === 0) return
        console.error('[smoke] FAILED assertions:', smokeFailures.join(' | '))
        app.exit(1)
      }
      try {
        fs.mkdirSync(smokeDir, { recursive: true })
        await wait(2000)
        await shot('main.png')
        const scenario = process.env.QS_SMOKE_SCENARIO
        const smokeCloudUrl = String(process.env.QS_SMOKE_CLOUD_URL || '').trim()
        const smokeCloudUser = String(process.env.QS_SMOKE_CLOUD_USERNAME || '').trim()
        const smokeCloudPassword = String(process.env.QS_SMOKE_CLOUD_PASSWORD || '')
        // 云端冒烟凭据只能由环境变量提供，客户端不内置任何测试账号。
        const smokeCloud = smokeCloudUser && smokeCloudPassword ? smokeCloudUrl : ''
        if (smokeCloudUrl && !smokeCloud) {
          console.log('[smoke] cloud scenarios skipped: QS_SMOKE_CLOUD_USERNAME / QS_SMOKE_CLOUD_PASSWORD not set')
        }
        if (scenario === '14') {
          try {
            win.focus()
            await wait(800)
            await js(`document.querySelector('[data-nav="group"]')?.click()`)
            await wait(1400)
            console.log(
              '[smoke] group page:',
              await js(
                `JSON.stringify({ chatLayout: !!document.querySelector('.chat-layout.group-chat-layout'), moduleBody: !!document.querySelector('.module-body'), groupModuleBody: !!document.querySelector('.group-module-body'), pageScroll: document.documentElement.scrollHeight > document.documentElement.clientHeight + 1, newGroupButtons: document.querySelectorAll('.sp-new').length, layout: !!document.querySelector('.group-layout'), groups: document.querySelectorAll('.group-item').length, members: document.querySelectorAll('.group-member-row').length, messages: document.querySelectorAll('.group-scroll .msg-user, .group-scroll .msg-assistant').length, hasComposer: !!document.querySelector('.group-composer textarea'), navActive: document.querySelector('.rail-btn.active')?.textContent?.trim() })`
              )
            )
            await shot('ui-14-group.png')
            await js(
              `(() => { const ta = document.querySelector('.group-composer textarea'); if (!ta) return; const set = Object.getOwnPropertyDescriptor(window.HTMLTextAreaElement.prototype, 'value').set; set.call(ta, '请从体验与工程角度评审这版浅色方案。'); ta.dispatchEvent(new Event('input', { bubbles: true })); })()`
            )
            await wait(400)
            await js(`document.querySelector('.group-send')?.click()`)
            await wait(2500)
            console.log(
              '[smoke] group sending:',
              await js(
                `JSON.stringify({ messages: document.querySelectorAll('.group-scroll .msg-user, .group-scroll .msg-assistant').length, typing: !!document.querySelector('.group-thinking'), running: !!document.querySelector('.group-composer .group-send') })`
              )
            )
            await shot('ui-14-group-sending.png')
            await wait(8000)
            console.log(
              '[smoke] group replies:',
              await js(
                `JSON.stringify({ messages: document.querySelectorAll('.group-scroll .msg-user, .group-scroll .msg-assistant').length, agentMessages: [...document.querySelectorAll('.group-scroll .msg-assistant .msg-name')].map((b) => b.textContent).slice(-6) })`
              )
            )
            await shot('ui-14-group-replies.png')
            await js(`document.querySelector('.group-attach-btn[aria-label="发送图片"]')?.click()`)
            await wait(700)
            console.log(
              '[smoke] group image draft:',
              await js(
                `JSON.stringify({ images: document.querySelectorAll('.group-draft-image').length, files: document.querySelectorAll('.group-draft-file').length, thumbLoaded: [...document.querySelectorAll('.group-draft-image img')].every((img) => img.naturalWidth > 0) })`
              )
            )
            await js(`document.querySelector('.group-attach-btn[aria-label="发送附件"]')?.click()`)
            await wait(700)
            console.log(
              '[smoke] group attachments draft:',
              await js(
                `JSON.stringify({ images: document.querySelectorAll('.group-draft-image').length, files: document.querySelectorAll('.group-draft-file').length, fileName: document.querySelector('.group-draft-file b')?.textContent, canSendWithoutText: !document.querySelector('.group-send')?.disabled })`
              )
            )
            await shot('ui-14-group-attachments-draft.png')
            await js(`document.querySelector('.group-send')?.click()`)
            await wait(450)
            console.log(
              '[smoke] group attachments sent:',
              await js(
                `JSON.stringify({ draftLeft: document.querySelectorAll('.group-draft-attachments > *').length, imageMessages: document.querySelectorAll('.group-attach-image').length, fileMessages: document.querySelectorAll('.group-attach-file').length, imageLoaded: [...document.querySelectorAll('.group-attach-image img')].every((img) => img.naturalWidth > 0), fileName: document.querySelector('.group-attach-file b')?.textContent })`
              )
            )
            await js(
              `[...document.querySelectorAll('.group-scroll .msg-user')].pop()?.scrollIntoView({ block: 'center' })`
            )
            await wait(100)
            await shot('ui-14-group-attachments-sent.png')
            await js(`document.querySelector('.group-attach-image')?.click()`)
            await wait(500)
            console.log(
              '[smoke] group image preview:',
              await js(
                `JSON.stringify({ open: !!document.querySelector('.group-lightbox'), name: document.querySelector('.group-lightbox-title b')?.textContent, imageLoaded: (document.querySelector('.group-lightbox-img img')?.naturalWidth || 0) > 0 })`
              )
            )
            await shot('ui-14-group-image-preview.png')
            await js(`document.querySelector('.group-lightbox')?.click()`)
            await wait(350)
            await wait(7000)
            console.log(
              '[smoke] group attachment replies:',
              await js(
                `JSON.stringify({ previewClosed: !document.querySelector('.group-lightbox'), messages: document.querySelectorAll('.group-scroll .msg-user, .group-scroll .msg-assistant').length, lastReplies: [...document.querySelectorAll('.group-scroll .msg-assistant .msg-name')].slice(-4).map((x) => x.textContent) })`
              )
            )
            await shot('ui-14-group-attachment-replies.png')
            await js(
              `[...document.querySelectorAll('.group-scroll .msg-user')].pop()?.scrollIntoView({ block: 'center' })`
            )
            await wait(250)
            await shot('ui-14-group-attachments-message.png')
            await js(`document.querySelector('#groupNewBtn, .sp-new')?.click()`)
            await wait(700)
            console.log(
              '[smoke] group create modal:',
              await js(
                `JSON.stringify({ modal: !!document.querySelector('.group-new-modal'), roles: document.querySelectorAll('.group-new-role').length, selected: document.querySelectorAll('.group-new-role.on').length, name: document.querySelector('.group-new-modal input')?.value, selects: document.querySelectorAll('.group-new-role select').length })`
              )
            )
            await shot('ui-14-group-create.png')
            await js(`document.querySelector('.group-new-role .group-new-role-head')?.click()`)
            await wait(300)
            await js(`document.querySelector('.group-new-modal .modal-foot .btn.primary')?.click()`)
            await wait(1200)
            console.log(
              '[smoke] group created:',
              await js(
                `JSON.stringify({ title: document.querySelector('.group-title')?.textContent, groups: document.querySelectorAll('.group-item').length, members: document.querySelectorAll('.group-member-row').length, names: [...document.querySelectorAll('.group-member-name')].map((x) => x.textContent).slice(0, 4) })`
              )
            )
            await shot('ui-14-group-created.png')
            await js(`document.querySelector('.group-favorite-btn')?.click()`)
            await wait(700)
            console.log(
              '[smoke] group favorite:',
              await js(
                `JSON.stringify({ first: document.querySelector('.group-item .group-item-name')?.textContent, favorited: document.querySelectorAll('.group-item.favorited').length, pressed: document.querySelector('.group-favorite-btn')?.getAttribute('aria-pressed'), label: document.querySelector('.group-favorite-btn')?.textContent?.trim(), sub: document.querySelector('.group-list-sub')?.textContent })`
              )
            )
            await shot('ui-14-group-favorite.png')
            await js(`document.querySelector('.group-delete-btn')?.click()`)
            await wait(500)
            console.log(
              '[smoke] group delete confirm:',
              await js(
                `JSON.stringify({ title: document.querySelector('.modal .modal-head h3')?.textContent, text: document.querySelector('.modal p')?.textContent, danger: !!document.querySelector('.modal .modal-foot .btn.danger') })`
              )
            )
            await shot('ui-14-group-delete-confirm.png')
            await js(`document.querySelector('.modal .modal-foot .btn.danger')?.click()`)
            await wait(1000)
            console.log(
              '[smoke] group deleted:',
              await js(
                `JSON.stringify({ groups: document.querySelectorAll('.group-item').length, active: document.querySelector('.group-title')?.textContent, deletedStillListed: [...document.querySelectorAll('.group-item-name')].some((x) => x.textContent === '产品研发协作群') })`
              )
            )
            await shot('ui-14-group-deleted.png')
          } catch (e) {
            console.error('[smoke] group check failed', e)
          }
        } else if (scenario === '13') {
          try {
            win.focus()
            await wait(800)
            console.log('[smoke] provenance ipc:', await js(`window.opc.invoke('app:provenance').then((r) => JSON.stringify(r))`))
            await js(`document.querySelector('#btnMenu')?.click()`)
            await wait(400)
            await js(`(() => { const el = [...document.querySelectorAll('.pop-item')].find((b) => b.textContent.includes('关于')); if (el) { el.dispatchEvent(new MouseEvent('mousedown', { bubbles: true })); el.click(); } })()`)
            await wait(900)
            console.log(
              '[smoke] about provenance:',
              await js(
                `(() => { const p = document.querySelector('.prov-panel'); if (!p) return 'NO_PANEL'; const qr = document.querySelector('#provQr'); const sig = p.querySelector('.prov-signature'); const m = document.querySelector('.modal'); return JSON.stringify({ cls: p.className, message: p.querySelector('.prov-message')?.textContent, code: p.querySelector('#provCode')?.textContent || '', qr: !!qr, qrLoaded: (qr?.naturalWidth || 0) > 0, qrSize: Math.round(qr?.getBoundingClientRect().width || 0), verifyUrl: p.querySelector('.prov-url')?.textContent || '', openBtn: document.querySelector('[data-open-verify]')?.textContent || '', issuer: p.querySelector('.prov-issuer-row > b')?.textContent || '', authExpires: p.querySelector('[data-auth-expires]')?.textContent || '', authBadge: p.querySelector('.prov-auth')?.textContent || '', expired: p.querySelector('.prov-auth')?.classList.contains('expired') || false, signature: !!sig, signatureLoaded: (sig?.naturalWidth || 0) > 0, signatureWidth: Math.round(sig?.getBoundingClientRect().width || 0), head: !!m?.querySelector('.modal-head'), hasBrandMark: m?.innerText.includes('品牌标识') || false, hasDeveloper: m?.innerText.includes('研发开发人员') || false }); })()`
              )
            )
            await shot('about-provenance.png')
          } catch (e) {
            console.error('[smoke] provenance check failed', e)
          }
        } else if (scenario === '12') {
          try {
            win.focus()
            await wait(700)
            const windowsAfterLogin = BrowserWindow.getAllWindows().filter((w) => !w.isDestroyed())
            console.log(
              '[smoke] windows after login:',
              JSON.stringify({
                count: windowsAfterLogin.length,
                login: windowsAfterLogin.some((w) => {
                  try {
                    return w.webContents.getURL().includes('login=1')
                  } catch {
                    return false
                  }
                })
              })
            )
            console.log('[smoke] ui shell:', await js(`JSON.stringify({ brand: document.querySelector('.tb-name')?.textContent, rail: [...document.querySelectorAll('.rail-nav .rail-btn')].map((b) => b.textContent.trim()), inspector: !!document.querySelector('.inspector') })`))
            await js(`document.querySelector('.sp-new')?.click()`)
            await wait(650)
            console.log('[smoke] new session agents:', await js(`(() => { const cards = [...document.querySelectorAll('.new-session-modal .agent-card')]; const grid = document.querySelector('.new-session-modal .ns-grid'); return JSON.stringify({ count: cards.length, online: cards.filter((c) => !c.disabled).length, cols: grid ? getComputedStyle(grid).gridTemplateColumns.split(' ').length : 0 }); })()`))
            await js(`(() => { const input = [...document.querySelectorAll('.new-session-modal input')].find((el) => el.placeholder && el.placeholder.includes('多引擎')); if (!input) return; const setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value').set; setter.call(input, 'E2E 界面验收会话'); input.dispatchEvent(new Event('input', { bubbles: true })); })()`)
            await js(`document.querySelector('[data-agent="opencode"]')?.click()`)
            await wait(300)
            await shot('ui-12-new-session.png')
            await js(`(() => { const btn = [...document.querySelectorAll('.new-session-modal .btn')].find((b) => b.textContent.includes('创建会话')); if (btn) btn.click(); })()`)
            await wait(900)
            console.log('[smoke] new session created:', await js(`JSON.stringify({ title: document.querySelector('.chat-title')?.textContent, modal: !!document.querySelector('.new-session-modal'), inspector: !!document.querySelector('.inspector') })`))
            await js(`(() => { const sel = document.querySelector('#sessionGroupBy'); if (!sel) return; const setter = Object.getOwnPropertyDescriptor(window.HTMLSelectElement.prototype, 'value').set; setter.call(sel, 'date'); sel.dispatchEvent(new Event('change', { bubbles: true })); })()`)
            await wait(400)
            console.log('[smoke] session groups:', await js(`JSON.stringify({ groups: [...document.querySelectorAll('.sess-group-name')].map((x) => x.textContent), headers: document.querySelectorAll('.sess-group-head').length, sortDisabled: document.querySelector('#sessionSort')?.disabled === true, items: document.querySelectorAll('.sess-item').length })`))
            await js(`document.querySelector('.sess-group-head')?.click()`)
            await wait(300)
            console.log('[smoke] session group collapse:', await js(`JSON.stringify({ expanded: document.querySelector('.sess-group-head')?.getAttribute('aria-expanded'), items: document.querySelectorAll('.sess-item').length })`))
            await js(`document.querySelector('.sess-group-head')?.click()`)
            await wait(250)
            await js(`(() => { const sel = document.querySelector('#sessionGroupBy'); if (!sel) return; const setter = Object.getOwnPropertyDescriptor(window.HTMLSelectElement.prototype, 'value').set; setter.call(sel, 'agent'); sel.dispatchEvent(new Event('change', { bubbles: true })); })()`)
            await wait(350)
            console.log('[smoke] session group agent:', await js(`JSON.stringify({ groups: [...document.querySelectorAll('.sess-group-name')].map((x) => x.textContent).slice(0, 4) })`))
            await js(`(() => { const sel = document.querySelector('#sessionGroupBy'); if (!sel) return; const setter = Object.getOwnPropertyDescriptor(window.HTMLSelectElement.prototype, 'value').set; setter.call(sel, 'none'); sel.dispatchEvent(new Event('change', { bubbles: true })); })()`)
            await wait(300)
            await js(`document.querySelector('#sessionSort')?.click()`)
            await wait(300)
            console.log('[smoke] session sort:', await js(`JSON.stringify({ text: document.querySelector('#sessionSort')?.textContent, disabled: document.querySelector('#sessionSort')?.disabled === true })`))
            await js(`(() => { const b = document.querySelector('#sessionSort'); if (b && b.textContent.includes('↑')) b.click(); })()`)
            await wait(250)
            await js(`document.querySelector('#btnMode')?.click()`)
            await wait(350)
            for (const modeName of ['仅可查看', '工作区内修改']) {
              await js(`(() => { const el = [...document.querySelectorAll('.mode-pop .pop-item')].find((b) => b.textContent.includes('${modeName}')); if (el) { el.dispatchEvent(new MouseEvent('mousedown', { bubbles: true })); el.click(); } })()`)
              await wait(450)
              console.log('[smoke] mode picked:', modeName, await js(`(() => { const btn = document.querySelector('#btnMode'); return JSON.stringify({ pill: btn ? btn.innerText : 'NO_BTN', popClosed: !document.querySelector('.mode-pop') }); })()`))
              await js(`document.querySelector('#btnMode')?.click()`)
              await wait(250)
            }
            await js(`document.querySelector('#btnMode')?.click()`)
            await wait(200)
            console.log('[smoke] inspector:', await js(`(() => ({ tabs: [...document.querySelectorAll('.insp-tabs button')].map((b) => b.textContent.trim()), hasStack: !!document.querySelector('.stack-card'), snapshots: document.querySelectorAll('.snap-row').length }))()`))
            await shot('ui-12-inspector.png')
            await js(`document.querySelector('[data-nav="engines"]').click()`)
            await wait(800)
            console.log('[smoke] engines page:', await js(`JSON.stringify({ title: document.querySelector('.module-title')?.textContent, cards: document.querySelectorAll('.engine-card').length, stats: [...document.querySelectorAll('.engine-stat b')].map((x) => x.textContent) })`))
            await shot('ui-12-engines.png')
            await js(`document.querySelector('[data-nav="models"]').click()`)
            await wait(800)
            console.log('[smoke] models page:', await js(`JSON.stringify({ title: document.querySelector('.module-title')?.textContent, engines: document.querySelectorAll('.picker-row').length, choices: document.querySelectorAll('.model-choice').length, banner: !!document.querySelector('.model-banner'), presetProvider: document.querySelector('.mp-meta span')?.textContent || '', hasPresetInfo: document.body.innerText.includes('套餐与额度说明') })`))
            await shot('ui-12-models.png')
            // 知识库导航节点已屏蔽：断言导航中不存在知识库入口（窗口存在、导航项数量正常、无 kb、文案无「知识库」）。
            const kbNavCheck = JSON.parse(
              String(
                await js(
                  `JSON.stringify({ nav: !!document.querySelector('[data-nav="kb"]'), railItems: [...document.querySelectorAll('.rail-nav .rail-btn')].map((x) => x.getAttribute('data-nav')), railCount: document.querySelectorAll('.rail-nav .rail-btn').length, railText: document.querySelector('.rail')?.textContent || '' })`
                )
              )
            ) as { nav: boolean; railItems: (string | null)[]; railCount: number; railText: string }
            const kbNavOk = !kbNavCheck.nav && kbNavCheck.railCount >= 5 && kbNavCheck.railItems.every((k) => k !== 'kb') && !kbNavCheck.railText.includes('知识库')
            console.log('[smoke] kb nav removed:', JSON.stringify({ nav: kbNavCheck.nav, railItems: kbNavCheck.railItems, railCount: kbNavCheck.railCount, hasKbText: kbNavCheck.railText.includes('知识库') }))
            assertSmoke('kb nav removed', kbNavOk, kbNavCheck)
            await js(`document.querySelector('[data-nav="flow"]').click()`)
            await wait(900)
            console.log('[smoke] flow page:', await js(`JSON.stringify({ title: document.querySelector('.module-title')?.textContent, templates: document.querySelectorAll('.wf-side-item').length, sections: document.querySelectorAll('.wf-section').length, tabs: document.querySelectorAll('.wf-tab').length })`))
            await shot('ui-12-flow.png')
            if (__DAWNSTACK_LOCAL_RELEASE__) {
              // 内置模板不再包含「正式发布」：选一个固定流程模板，再用「发布版本节点」按钮手动加入发布节点
              await js(`([...document.querySelectorAll('.wf-side-item')].find((x) => x.textContent.includes('每日工作汇总'))?.click())`)
              await wait(700)
              await js(`([...document.querySelectorAll('button')].find((b) => b.textContent.includes('发布版本节点'))?.click())`)
              await wait(700)
              console.log('[smoke] release node:', await js(`JSON.stringify({ cards: document.querySelectorAll('.wf-node-card.is-release').length, box: !!document.querySelector('.wf-release-box'), scopes: document.querySelectorAll('.wf-release-box option').length, addBtn: [...document.querySelectorAll('button')].some((b) => b.textContent.includes('发布版本节点')) })`))
              await shot('ui-12-flow-release.png')
              await js(`document.querySelector('[data-nav="release"]').click()`)
              await wait(2200)
              console.log('[smoke] release page:', await js(`JSON.stringify({ title: document.querySelector('.module-title')?.textContent, hasForm: !!document.querySelector('.rel-form'), hasRepo: !!document.querySelector('.rel-repo-meta'), hasScopes: document.querySelectorAll('.rel-scope').length, hasRemote: document.querySelectorAll('.rel-remote').length > 0 })`))
              await shot('ui-12-release.png')
            } else {
              console.log('[smoke] local-only absent:', await js(`JSON.stringify({ nav: !!document.querySelector('[data-nav="release"]'), templates: document.querySelectorAll('.wf-side-item').length, modules: [...document.querySelectorAll('.rail-nav .rail-btn')].length })`))
            }
            await js(`document.querySelector('[data-nav="stats"]').click()`)
            await wait(900)
            console.log('[smoke] stats page:', await js(`(() => { const p = document.querySelector('.sa-module'); if (!p) return 'NO_STATS'; return JSON.stringify({ metrics: p.querySelectorAll('.sa-metrics > div').length, cards: p.querySelectorAll('.sa-grid .sa-card').length, hasTokenTitle: p.innerText.includes('Token 总用量'), hasAreaChart: !!p.querySelector('.sa-area'), hasDonut: !!p.querySelector('.sa-donut'), hasGauge: !!p.querySelector('.sa-gauge') }); })()`))
            await shot('ui-12-stats.png')
            await js(`document.querySelector('[data-nav="settings"]').click()`)
            await wait(800)
            console.log('[smoke] settings page:', await js(`JSON.stringify({ title: document.querySelector('.module-title')?.textContent, cards: document.querySelectorAll('.settings-card').length, themes: document.querySelectorAll('.theme-option').length, about: document.body.innerText.includes('Dawnstack') })`))
            await js(`([...document.querySelectorAll('.theme-option')].find((b) => b.textContent.includes('深色')))?.click()`)
            await wait(700)
            console.log('[smoke] dark theme:', await js(`JSON.stringify({ theme: document.documentElement.dataset.theme, surface: getComputedStyle(document.querySelector('.settings-card')).backgroundColor })`))
            await shot('ui-12-dark.png')
            await js(`([...document.querySelectorAll('.theme-option')].find((b) => b.textContent.includes('浅色')))?.click()`)
            await wait(600)
            // 设置已统一为单个页面：界面缩放直接在设置页生效，不再弹出重复的「高级设置」弹窗。
            console.log('[smoke] advanced settings:', await js(`JSON.stringify({ hasScale: !!document.querySelector('#uiScaleSelect'), value: document.querySelector('#uiScaleSelect')?.value, hasSave: false, unifiedPage: !document.querySelector('.modal-layer'), hasRemovedDuplicates: !document.body.innerText.includes('软件更新清单 URL') && !document.body.innerText.includes('云端协作服务') && !document.body.innerText.includes('关于Dawnstack') })`))
            await shot('ui-12-settings-unified.png')
            await js(`(() => { const el = document.querySelector('#uiScaleSelect'); if (!el) return; const setter = Object.getOwnPropertyDescriptor(window.HTMLSelectElement.prototype, 'value').set; setter.call(el, '110'); el.dispatchEvent(new Event('change', { bubbles: true })); })()`)
            await wait(900)
            console.log('[smoke] ui scale applied:', JSON.stringify({ zoom: win.webContents.getZoomFactor() }))
            await shot('ui-12-scale-110.png')
            await js(`(() => { const el = document.querySelector('#uiScaleSelect'); if (!el) return; const setter = Object.getOwnPropertyDescriptor(window.HTMLSelectElement.prototype, 'value').set; setter.call(el, '100'); el.dispatchEvent(new Event('change', { bubbles: true })); })()`)
            await wait(800)
            console.log('[smoke] ui scale restored:', JSON.stringify({ zoom: win.webContents.getZoomFactor() }))
            await js(`document.querySelector('[data-nav="chat"]').click()`)
            await wait(500)
            const chatBounds = win.getBounds()
            win.setSize(1700, 950)
            await wait(700)
            await js(`(() => { const items = [...document.querySelectorAll('.sess-item')]; const target = items.find((el) => { const pv = el.querySelector('.sess-preview'); const t = (pv?.textContent || '').trim(); return t && !t.includes('还没有消息') && !t.includes('正在思考'); }); if (target) target.click(); })()`)
            await wait(900)
            console.log('[smoke] chat width:', await js(`JSON.stringify({ maxWidth: getComputedStyle(document.querySelector('.chat-inner')).maxWidth, innerWidth: Math.round(document.querySelector('.chat-inner').getBoundingClientRect().width), composerWidth: Math.round(document.querySelector('.composer').getBoundingClientRect().width), viewport: window.innerWidth })`))
            await shot('ui-12-wide-chat.png')
            win.setSize(chatBounds.width, chatBounds.height)
            await wait(600)
            notifications.push('info', 'E2E 通知消息', '详情：这是用于验证通知列表与消息详情的测试通知。')
            await wait(400)
            await js(`document.querySelector('#btnNotify')?.click()`)
            await wait(700)
            console.log('[smoke] notify page:', await js(`(() => { const p = document.querySelector('.notify-page'); if (!p) return 'NO_PAGE'; return JSON.stringify({ title: p.querySelector('.module-title')?.textContent, items: p.querySelectorAll('.notify-card').length, unread: p.querySelectorAll('.notify-card.unread').length, detail: !!p.querySelector('#notifyDetail') }); })()`))
            await js(`document.querySelector('.notify-card')?.click()`)
            await wait(500)
            console.log('[smoke] notify detail:', await js(`(() => { const d = document.querySelector('#notifyDetail'); if (!d) return 'NO_DETAIL'; return JSON.stringify({ title: d.querySelector('.notify-detail-title')?.textContent || '', meta: d.querySelector('.notify-detail-meta')?.textContent || '', body: (d.querySelector('.notify-detail-body')?.textContent || '').slice(0, 80) }); })()`))
            await shot('ui-12-notify.png')
            await js(`document.querySelector('.notify-page [data-nav="chat"]')?.click()`)
            await wait(600)
            await js(`document.querySelector('#btnMenu')?.click()`)
            await wait(400)
            await js(`(() => { const el = [...document.querySelectorAll('.pop-item')].find((b) => b.textContent.includes('关于')); if (el) { el.dispatchEvent(new MouseEvent('mousedown', { bubbles: true })); el.click(); } })()`)
            await wait(700)
            console.log('[smoke] about panel:', await js(`(() => { const p = document.querySelector('.prov-panel'); if (!p) return 'NO_PANEL'; const m = document.querySelector('.modal'); return JSON.stringify({ cls: p.className, message: p.querySelector('.prov-message')?.textContent, hasCopy: !!p.querySelector('[data-copy-code]'), qr: !!p.querySelector('#provQr'), head: !!m?.querySelector('.modal-head'), hasBrandMark: m?.innerText.includes('品牌标识') || false, hasDeveloper: m?.innerText.includes('研发开发人员') || false }); })()`))
            await js(`document.querySelector('.modal-foot .btn')?.click()`)
            await wait(300)
            await js(`document.querySelector('#btnMenu')?.click()`)
            await wait(400)
            await js(`(() => { const el = [...document.querySelectorAll('.pop-item')].find((b) => b.textContent.includes('环境检测')); if (el) { el.dispatchEvent(new MouseEvent('mousedown', { bubbles: true })); el.click(); } })()`)
            await wait(800)
            console.log('[smoke] env modal:', await js(`(() => { const m = document.querySelector('.modal'); if (!m) return 'NO_MODAL'; const grid = m.querySelector('.env-grid'); const rows = [...m.querySelectorAll('.env-row')]; return JSON.stringify({ width: m.offsetWidth, height: m.offsetHeight, cols: grid ? getComputedStyle(grid).gridTemplateColumns.split(' ').length : 0, rows: rows.length, hasAutoHint: m.innerText.includes('自动检测本机已安装') }); })()`))
            await js(`document.querySelector('.modal .icon-btn')?.click()`)
            await wait(300)
            await js(`document.querySelector('#btnSplitView')?.click()`)
            await wait(500)
            console.log('[smoke] split picker:', await js(`JSON.stringify({ items: document.querySelectorAll('.split-item').length })`))
            await js(`document.querySelector('.split-item')?.click()`)
            await wait(600)
            console.log('[smoke] split view:', await js(`(() => ({ panes: document.querySelectorAll('.chat-panes > .chat-main').length, titles: [...document.querySelectorAll('.chat-panes .chat-title')].map((x) => x.textContent), closeBtn: !!document.querySelector('#btnCloseSplit') }))()`))
            await shot('ui-12-split.png')
            await js(`document.querySelector('#btnCloseSplit')?.click()`)
            await wait(350)
            console.log('[smoke] split closed:', await js(`document.querySelectorAll('.chat-panes > .chat-main').length`))
            await js(`document.querySelector('#btnUser')?.click()`)
            await wait(400)
            console.log('[smoke] user pop:', await js(`(() => { const p = document.querySelector('.user-pop'); return p ? JSON.stringify({ name: p.querySelector('.user-pop-name')?.textContent, account: p.querySelector('.user-pop-account')?.textContent, status: p.querySelector('.user-pop-status')?.textContent, logout: p.querySelector('#btnLogout')?.textContent }) : 'NO_POP'; })()`))
            await shot('ui-13-user-pop.png')
            await js(`document.querySelector('#btnLogout')?.click()`)
            await wait(1200)
            const winsAfterLogout = BrowserWindow.getAllWindows().filter((w) => !w.isDestroyed())
            const loginAfterLogout = winsAfterLogout.find((w) => w !== win && w.webContents.getURL().includes('login=1'))
            const loginFormShown = loginAfterLogout ? await loginAfterLogout.webContents.executeJavaScript(`JSON.stringify({ hasForm: !!document.querySelector('#loginSubmit'), title: document.querySelector('.login-title')?.textContent })`, true) : 'NO_LOGIN_WINDOW'
            console.log('[smoke] after logout:', JSON.stringify({ windows: winsAfterLogout.length, mainDestroyed: win.isDestroyed(), login: loginFormShown }))
          } catch (e) {
            console.error('[smoke] ui check failed', e)
          }
        } else if (scenario === '120') {
          try {
            win.webContents.on('console-message', (_e, level, message) => {
              if (level >= 2) console.log('[renderer-error]', message)
            })
            win.focus()
            await wait(800)
            console.log('[smoke] initial bg:', await js(`JSON.stringify({ mode: document.documentElement.dataset.bg || 'default', theme: document.documentElement.dataset.theme, image: getComputedStyle(document.querySelector('.window')).backgroundImage.slice(0, 48) })`))
            // 左下角小齿轮已移除
            console.log('[smoke] settings gear removed:', await js(`!document.querySelector('#btnSettings')`))
            const setGroup = async (v: string): Promise<void> => {
              await js(`(() => { const sel = document.querySelector('#sessionGroupBy'); if (!sel) return; const setter = Object.getOwnPropertyDescriptor(window.HTMLSelectElement.prototype, 'value').set; setter.call(sel, '${v}'); sel.dispatchEvent(new Event('change', { bubbles: true })); })()`)
              await wait(350)
            }
            await setGroup('date')
            console.log('[smoke] group date:', await js(`(() => JSON.stringify({ groups: [...document.querySelectorAll('.sess-group')].map((g) => ({ name: g.querySelector('.sess-group-name')?.textContent, count: g.querySelector('.sess-group-count')?.textContent })), sortDisabled: document.querySelector('#sessionSort')?.disabled }))()`))
            await shot('ui-00a-group-date.png')
            const beforeCollapse = Number(await js(`document.querySelectorAll('.sess-item').length`))
            await js(`document.querySelector('.sess-group-head')?.click()`)
            await wait(350)
            const collapsedInfo = await js(`(() => { const g = document.querySelector('.sess-group'); const h = g?.querySelector('.sess-group-head'); return JSON.stringify({ collapsed: g?.classList.contains('collapsed'), expanded: h?.getAttribute('aria-expanded'), items: document.querySelectorAll('.sess-item').length }); })()`)
            console.log('[smoke] group collapse:', JSON.stringify({ before: beforeCollapse, after: collapsedInfo }))
            await shot('ui-00a2-group-collapsed.png')
            await js(`document.querySelector('.sess-group-head')?.click()`)
            await wait(300)
            await setGroup('agent')
            console.log('[smoke] group agent:', await js(`(() => JSON.stringify({ groups: [...document.querySelectorAll('.sess-group')].slice(0, 5).map((g) => ({ name: g.querySelector('.sess-group-name')?.textContent, count: g.querySelector('.sess-group-count')?.textContent })), sortDisabled: document.querySelector('#sessionSort')?.disabled }))()`))
            await shot('ui-00b-group-agent.png')
            console.log('[smoke] filter chips:', await js(`(() => JSON.stringify([...document.querySelectorAll('.sess-filter .chip')].map((c) => c.textContent)))()`))
            // 设置当前会话工作目录并验证按工作目录分组
            const activeSid = String((await js(`document.querySelector('.sess-item.active')?.getAttribute('data-session-id') || ''`)) || '')
            if (activeSid) {
              await js(`window.opc.invoke('session:setWorkDir', { id: ${JSON.stringify(activeSid)}, workDir: ${JSON.stringify(smokeDir)} })`)
              await wait(400)
            }
            await setGroup('workdir')
            console.log('[smoke] group workdir:', await js(`(() => JSON.stringify({ groups: [...document.querySelectorAll('.sess-group')].slice(0, 5).map((g) => ({ name: g.querySelector('.sess-group-name')?.textContent, count: g.querySelector('.sess-group-count')?.textContent, title: g.querySelector('.sess-group-head')?.getAttribute('title') })) }))()`))
            await shot('ui-00c-group-workdir.png')
            await setGroup('none')
            await js(`document.querySelector('[data-nav="menu"]').click()`)
            await wait(500)
            console.log('[smoke] menu open:', await js(`(() => { const p = document.querySelector('.menu-pop'); return !!p && getComputedStyle(p).display !== 'none' ? p.innerText.split(String.fromCharCode(10)).join(' | ') : 'NOT_VISIBLE'; })()`))
            await shot('ui-01-menu.png')
            await js(`(() => { const el = [...document.querySelectorAll('.menu-pop .pop-item')].find((b) => b.textContent.includes('关于')); if (el) { el.dispatchEvent(new MouseEvent('mousedown', { bubbles: true })); el.click(); } })()`)
            await wait(500)
            console.log('[smoke] about modal:', await js(`(() => { const m = document.querySelector('.modal'); return m ? JSON.stringify({ hasCopyright: m.innerText.includes('版权信息'), hasVersion: m.innerText.includes('客户端版本'), hasDemo: m.innerText.includes('演示'), text: m.innerText.split(String.fromCharCode(10)).join(' | ') }) : 'NO_MODAL'; })()`))
            await shot('ui-01a-about.png')
            await js(`document.querySelector('.modal-foot .btn')?.click()`)
            await wait(300)
            await js(`document.querySelector('[data-nav="menu"]').click()`)
            await wait(400)
            await js(`document.querySelector('[data-menu="update"]')?.click()`)
            await wait(900)
            console.log('[smoke] update modal:', await js(`(() => { const m = document.querySelector('.modal'); return m ? JSON.stringify({ title: m.querySelector('h3')?.textContent, hasCurrent: m.innerText.includes('当前版本'), text: m.innerText.split(String.fromCharCode(10)).filter(Boolean).slice(0, 5).join(' | ') }) : 'NO_MODAL'; })()`))
            await shot('ui-01c-update.png')
            await js(`document.querySelector('.modal .icon-btn')?.click()`)
            await wait(300)
            await js(`document.querySelector('[data-nav="menu"]').click()`)
            await wait(400)
            await js(`(() => { const el = [...document.querySelectorAll('.pop-item')].find(b => b.textContent.includes('环境检测')); if (el) { el.dispatchEvent(new MouseEvent('mousedown', { bubbles: true })); el.click(); } })()`)
            await wait(700)
            console.log('[smoke] env modal:', await js(`(() => { const m = document.querySelector('.modal'); if (!m) return 'NO_MODAL'; const grid = m.querySelector('.env-grid'); const rows = [...m.querySelectorAll('.env-row')]; const installed = rows.filter((r) => r.querySelector('.tag') && r.querySelector('.tag').textContent === '可用').length; const notInstalled = rows.filter((r) => r.querySelector('.tag') && r.querySelector('.tag').textContent === '未安装').length; const downloads = rows.filter((r) => r.querySelector('[id^="envDownload-"]')).length; const sample = rows.slice(0, 6).map((r) => r.textContent); return JSON.stringify({ width: m.offsetWidth, height: m.offsetHeight, cols: grid ? getComputedStyle(grid).gridTemplateColumns.split(' ').length : 0, rows: rows.length, installed, notInstalled, downloads, hasSimulatedWord: m.innerText.includes('模拟'), hasAutoHint: m.innerText.includes('自动检测本机已安装'), sample }); })()`))
            await shot('ui-01b-env.png')
            await js(`document.querySelector('.modal .icon-btn')?.click()`)
            await wait(300)
            await js(`document.querySelector('[data-nav="menu"]').click()`)
            await wait(400)
            await js(`(() => { const el = [...document.querySelectorAll('.pop-item')].find(b => b.textContent.includes('设置')); if (el) { el.dispatchEvent(new MouseEvent('mousedown', { bubbles: true })); el.click(); } })()`)
            await wait(700)
            console.log('[smoke] settings page from menu:', await js(`(() => { const p = document.querySelector('.module'); return p ? JSON.stringify({ title: p.querySelector('.module-title')?.textContent, modal: !!document.querySelector('.modal'), cards: p.querySelectorAll('.settings-card').length, isUnified: !!document.querySelector('#uiScaleSelect') }) : 'NO_PAGE'; })()`))
            console.log('[smoke] settings new fields:', await js(`(() => { const p = document.querySelector('.module'); return p ? JSON.stringify({ shortcuts: p.innerText.includes('快捷键'), diagnostics: p.innerText.includes('导出诊断包'), autoUpdate: p.innerText.includes('启动时自动检查更新'), removedDuplicates: !p.innerText.includes('软件更新清单 URL') && !p.innerText.includes('云端协作服务') && !p.innerText.includes('关于Dawnstack'), cards: p.querySelectorAll('.settings-card').length }) : 'NO_PAGE'; })()`))
            await shot('ui-02-settings.png')
            await js(`document.querySelector('[data-nav="chat"]')?.click()`)
            await wait(500)
            await js(`document.querySelector('#btnModel')?.click()`)
            await wait(500)
            console.log('[smoke] model pop:', await js(`(() => { const p = document.querySelector('.model-pop'); return p ? p.innerText.split(String.fromCharCode(10)).join(' | ') : 'NO_POP'; })()`))
            await shot('ui-03-model.png')
            // 通用选择：点选「自定义大模型」分组下的第一个模型，不硬编码任何用户自定义模型名称
            await js(`(() => { const pop = document.querySelector('.model-pop'); if (!pop) return false; const title = [...pop.querySelectorAll('.pop-title')].find(t => t.textContent.includes('自定义大模型')); const el = title ? title.nextElementSibling : null; if (el && el.classList.contains('pop-item')) { el.dispatchEvent(new MouseEvent('mousedown', { bubbles: true })); el.click(); return true; } return false; })()`)
            await wait(700)
            console.log('[smoke] custom picked:', await js(`(() => { const btn = document.querySelector('#btnModel'); const pop = document.querySelector('.model-pop'); return JSON.stringify({ pill: btn ? btn.innerText : 'NO_BTN', popClosed: !pop, popText: pop ? pop.innerText.slice(0, 80) : '' }); })()`))
            await shot('ui-05-custom-picked.png')
            await js(`document.querySelector('#btnMode')?.click()`)
            await wait(450)
            console.log('[smoke] mode pop:', await js(`(() => { const p = document.querySelector('.mode-pop'); return p ? p.innerText.split(String.fromCharCode(10)).join(' | ') : 'NO_POP'; })()`))
            await shot('ui-05a-mode-pop.png')
            for (const modeName of ['仅可查看', '工作区内修改']) {
              await js(`(() => { const el = [...document.querySelectorAll('.mode-pop .pop-item')].find((b) => b.textContent.includes('${modeName}')); if (el) { el.dispatchEvent(new MouseEvent('mousedown', { bubbles: true })); el.click(); } })()`)
              await wait(500)
              console.log('[smoke] mode picked:', modeName, await js(`(() => { const btn = document.querySelector('#btnMode'); return JSON.stringify({ pill: btn ? btn.innerText : 'NO_BTN', popClosed: !document.querySelector('.mode-pop') }); })()`))
              await js(`document.querySelector('#btnMode')?.click()`)
              await wait(350)
            }
            await js(`(() => { const el = [...document.querySelectorAll('.mode-pop .pop-item')].find((b) => b.textContent.includes('工作区内修改')); if (el) { el.dispatchEvent(new MouseEvent('mousedown', { bubbles: true })); el.click(); } })()`)
            await wait(500)
            await js(`document.querySelector('#btnModel')?.click()`)
            await wait(400)
            console.log('[smoke] reopen model pop:', await js(`(() => { const p = document.querySelector('.model-pop'); return p ? p.innerText.split(String.fromCharCode(10)).join(' | ') : 'NO_POP'; })()`))
            await shot('ui-06-model-reopen.png')
            await js(`document.querySelector('#btnModel')?.click()`)
            await wait(200)
            await js(`document.querySelector('#btnModel')?.click()`)
            await wait(250)
            await js(`document.querySelector('button[title^="新建会话"]')?.click()`)
            await wait(600)
            console.log('[smoke] new session agents:', await js(`(() => { const cards = [...document.querySelectorAll('.agent-card')]; return JSON.stringify({ count: cards.length, online: cards.filter(c => !c.disabled).length, offline: cards.filter(c => c.disabled).length, selected: cards.find(c => c.classList.contains('sel'))?.querySelector('.an')?.textContent, statuses: cards.map(c => (c.disabled ? '离线' : '在线')) }); })()`))
            console.log('[smoke] new session layout:', await js(`(() => { const m = document.querySelector('.modal'); const g = document.querySelector('.agent-grid'); const cols = g ? getComputedStyle(g).gridTemplateColumns.split(' ').length : 0; return JSON.stringify({ modalWidth: m ? m.offsetWidth : 0, modalHeight: m ? m.offsetHeight : 0, cols }); })()`))
            await shot('ui-04-new-session.png')
            console.log('[smoke] new session default hint:', await js(`(() => { const m = document.querySelector('.modal'); const line = m ? [...m.querySelectorAll('div')].map(d => d.textContent || '').find(t => t.includes('默认模型：')) : ''; return line || 'NO_HINT'; })()`))
            await js(`document.querySelector('#newOk')?.click()`)
            await wait(800)
            console.log('[smoke] new session default model:', await js(`(() => { const btn = document.querySelector('#btnModel'); return btn ? btn.innerText : 'NO_BTN'; })()`))
            notifications.push('info', 'E2E 通知消息', '详情：这是用于验证通知列表与消息详情的测试通知。')
            await wait(400)
            await js(`document.querySelector('#btnNotify')?.click()`)
            await wait(700)
            console.log('[smoke] notify page:', await js(`(() => { const p = document.querySelector('.notify-page'); if (!p) return 'NO_PAGE'; return JSON.stringify({ title: p.querySelector('.module-title')?.textContent, items: p.querySelectorAll('.notify-card').length, unread: p.querySelectorAll('.notify-card.unread').length, detail: !!p.querySelector('#notifyDetail') }); })()`))
            await js(`document.querySelector('.notify-card')?.click()`)
            await wait(500)
            console.log('[smoke] notify detail:', await js(`(() => { const d = document.querySelector('#notifyDetail'); if (!d) return 'NO_DETAIL'; return JSON.stringify({ title: d.querySelector('.notify-detail-title')?.textContent || '', meta: d.querySelector('.notify-detail-meta')?.textContent || '', body: (d.querySelector('.notify-detail-body')?.textContent || '').slice(0, 80) }); })()`))
            await shot('ui-07-notify.png')
            await js(`document.querySelector('.notify-page [data-nav="chat"]')?.click()`)
            await wait(600)
            await js(`(() => { const items = [...document.querySelectorAll('.sess-item')]; const target = items.find((el) => { const pv = el.querySelector('.sess-preview'); return pv && !pv.classList.contains('empty'); }); if (target) { target.click(); return true; } return false; })()`)
            await wait(900)
            await js(`(() => { const btn = [...document.querySelectorAll('.act-btn')].find((b) => (b.textContent || '').includes('分享')); if (btn) { btn.click(); return true; } return false; })()`)
            await wait(600)
            console.log('[smoke] share modal:', await js(`(() => { const m = document.querySelector('.modal'); if (!m) return 'NO_MODAL'; const b = m.querySelector('#btnShareWechat'); return JSON.stringify({ title: m.querySelector('h3')?.textContent, button: b ? b.textContent : 'NO_BTN', buttons: [...m.querySelectorAll('.modal-foot button')].map((x) => x.textContent) }); })()`))
            await shot('ui-08-share.png')
            await js(`document.querySelector('#btnShareWechat')?.click()`)
            let helperWin: BrowserWindow | undefined
            for (let i = 0; i < 16; i++) {
              await wait(500)
              helperWin = BrowserWindow.getAllWindows().find((w) => w !== win && !w.isDestroyed())
              if (helperWin) break
            }
            console.log('[smoke] share wechat:', await js(`(() => { const m = document.querySelector('.modal'); const t = [...document.querySelectorAll('.toast, .wx-login-wait, .wx-login-title')].map((x) => x.textContent).join(' | '); return JSON.stringify({ toast: t, modalOpen: !!m, modalText: m ? m.innerText.slice(0, 120) : '' }); })()`))
            console.log('[smoke] clipboard:', JSON.stringify((await clipboard.readText()).slice(0, 60)))
            await shot('ui-09-share-wechat.png')
            if (helperWin) {
              await wait(500)
              const helperText = await helperWin.webContents.executeJavaScript(`(() => ({ title: document.title, hasBtn: !!document.getElementById('btnPasteSend'), body: document.body.innerText.split(String.fromCharCode(10)).filter(Boolean).slice(0, 6).join(' | ') }))()`, true)
              console.log('[smoke] wechat helper:', JSON.stringify(helperText))
              const hImg = await helperWin.webContents.capturePage()
              fs.writeFileSync(path.join(smokeDir, 'ui-10-wechat-helper.png'), hImg.toPNG())
              helperWin.close()
            } else {
              console.log('[smoke] wechat helper: NONE')
            }
            // 统计页（Token 用量看板）
            await js(`document.querySelector('[data-nav="stats"]')?.click()`)
            await wait(900)
            console.log('[smoke] stats page:', await js(`(() => { const p = document.querySelector('.stats-page'); if (!p) return 'NO_STATS'; const kpis = [...p.querySelectorAll('.stats-kpi .val')].map((x) => x.textContent); return JSON.stringify({ kpis, cards: p.querySelectorAll('.stats-card').length, hasTokenTitle: p.innerText.includes('Token 总用量'), hasBarChart: !!p.querySelector('.stb-chart'), hasAgentList: !!p.querySelector('.stats-agent-list'), note: p.querySelector('.stats-note')?.textContent?.slice(0, 50) }); })()`))
            await shot('ui-11-stats.png')
            await js(`document.querySelector('#themeSwitch')?.click()`)
            await wait(350)
            console.log('[smoke] theme pop:', await js(`(() => { const p = document.querySelector('.theme-pop'); return p ? JSON.stringify({ options: [...p.querySelectorAll('[data-theme-option]')].map((x) => x.getAttribute('data-theme-option')), bgOptions: [...p.querySelectorAll('[data-bg-option]')].map((x) => x.getAttribute('data-bg-option')) }) : 'NO_POP'; })()`))
            await js(`document.querySelector('[data-bg-option="color"]')?.click()`)
            await wait(450)
            await js(`document.querySelectorAll('.theme-bg-swatch')[2]?.click()`)
            await wait(500)
            console.log('[smoke] bg color:', await js(`JSON.stringify({ mode: document.documentElement.dataset.bg, color: getComputedStyle(document.querySelector('.window')).backgroundColor, mainBg: getComputedStyle(document.querySelector('.main') || document.querySelector('.module') || document.body).backgroundColor })`))
            await shot('ui-12-bg-color.png')
            await js(`document.querySelector('[data-bg-option="default"]')?.click()`)
            await wait(350)
            await js(`document.querySelector('#themeSwitch')?.click()`)
            await wait(250)
            await js(`document.querySelector('[data-nav="chat"]')?.click()`)
            await wait(300)
            // 分栏视图
            await js(`document.querySelector('#btnSplitView')?.click()`)
            await wait(450)
            console.log('[smoke] split picker:', await js(`(() => { const m = document.querySelector('.modal'); const items = [...document.querySelectorAll('.split-item')]; return JSON.stringify({ items: items.length, picked: items[0]?.querySelector('.split-item-title')?.textContent || '' }); })()`))
            await js(`document.querySelector('.split-item')?.click()`)
            await wait(600)
            console.log('[smoke] split view:', await js(`(() => ({ panes: document.querySelectorAll('.chat-panes > .main').length, titles: [...document.querySelectorAll('.chat-panes .agent-title .name')].map((x) => x.textContent), closeBtn: !!document.querySelector('#btnCloseSplit') }))()`))
            await shot('ui-14-split.png')
            await js(`document.querySelector('#btnCloseSplit')?.click()`)
            await wait(350)
            console.log('[smoke] split closed:', await js(`document.querySelectorAll('.chat-panes > .main').length`))
            // 左下角登录用户展示与退出登录
            await js(`document.querySelector('#btnUser')?.click()`)
            await wait(400)
            console.log('[smoke] user pop:', await js(`(() => { const p = document.querySelector('.user-pop'); return p ? JSON.stringify({ name: p.querySelector('.user-pop-name')?.textContent, account: p.querySelector('.user-pop-account')?.textContent, status: p.querySelector('.user-pop-status')?.textContent, logout: p.querySelector('#btnLogout')?.textContent }) : 'NO_POP'; })()`))
            await shot('ui-13-user-pop.png')
            await js(`document.querySelector('#btnLogout')?.click()`)
            await wait(1200)
            const winsAfterLogout = BrowserWindow.getAllWindows().filter((w) => !w.isDestroyed())
            const loginAfterLogout = winsAfterLogout.find((w) => w !== win && w.webContents.getURL().includes('login=1'))
            const loginFormShown = loginAfterLogout ? await loginAfterLogout.webContents.executeJavaScript(`JSON.stringify({ hasForm: !!document.querySelector('#loginSubmit'), title: document.querySelector('.login-title')?.textContent })`, true) : 'NO_LOGIN_WINDOW'
            console.log('[smoke] after logout:', JSON.stringify({ windows: winsAfterLogout.length, mainDestroyed: win.isDestroyed(), login: loginFormShown }))
          } catch (e) {
            console.error('[smoke] ui check failed', e)
          }
        } else         if (scenario === '11') {
          try {
            const cm = settings.get().customModels[0]
            if (!cm) {
              console.log('[smoke] custom model: no custom model configured')
            } else {
              const s = sessions.create('deveco', '自定义大模型验证')
              sessions.setModel(s.id, cm.modelId)
              const sent = await orchestrator.send({ sessionId: s.id, text: '你好，请只回复 ok', model: cm.modelId })
              let bot = undefined as ReturnType<typeof messageRepo.get>
              for (let i = 0; i < 600; i++) {
                const m = messageRepo.get(sent.assistantMessageId)
                if (m && m.status !== 'running') { bot = m; break }
                await wait(100)
              }
              console.log('[smoke] custom model:', JSON.stringify({ name: cm.name, modelId: cm.modelId, status: bot?.status, model: bot?.model, content: (bot?.content || '').slice(0, 120), think: bot?.thinkCount, durationMs: bot?.durationMs, tokens: { prompt: bot?.promptTokens, completion: bot?.completionTokens, total: bot?.totalTokens }, error: bot?.errorMsg }))
              await wait(400)
              await shot('custom-model.png')
            }
          } catch (e) {
            console.error('[smoke] custom model failed', e)
          }
        } else         if (scenario === '9') {
          try {
            win.focus()
            await wait(400)
            await js(`document.querySelector('#themeSwitch').click()`)
            await wait(350)
            await shot('theme-01-menu.png')
            await js(`document.querySelector('[data-theme-option="dark"]').click()`)
            await wait(700)
            await shot('theme-02-dark.png')
            const darkOk = await js(`document.documentElement.dataset.theme === 'dark' && getComputedStyle(document.querySelector('.main')).backgroundColor`)
            console.log('[smoke] dark theme:', darkOk)
            // 知识库节点已屏蔽：深色主题截图改用引擎页。
            await js(`document.querySelector('[data-nav="engines"]').click()`)
            await wait(700)
            await shot('theme-03-dark-engines.png')
            await js(`document.querySelector('[data-nav="chat"]').click()`)
            await wait(500)
            await js(`document.querySelector('#themeSwitch').click()`)
            await wait(300)
            await js(`document.querySelector('[data-theme-option="light"]').click()`)
            await wait(600)
            console.log('[smoke] light theme:', await js(`document.documentElement.dataset.theme === 'light'`))
            await shot('theme-04-light.png')
            await js(`document.querySelector('#themeSwitch').click()`)
            await wait(250)
            await js(`document.querySelector('[data-theme-option="system"]').click()`)
            await wait(500)
            console.log('[smoke] system theme:', await js(`document.documentElement.dataset.theme === 'light' || document.documentElement.dataset.theme === 'dark'`))
          } catch (e) {
            console.error('[smoke] theme failed', e)
          }
        } else         if (scenario === '8') {
          try {
            const adapter = registry.get('opencode') as unknown as { getCommand?: (r: unknown) => { cmd: string; args: string[] } }
            const st = registry.getStatus('opencode')
            console.log('[smoke] real status:', JSON.stringify({ online: st.online, simulated: st.simulated, path: st.path, version: st.version }))
            if (adapter.getCommand) console.log('[smoke] real cmd:', JSON.stringify(adapter.getCommand({ runId: 'probe', prompt: 'x', model: AGENTS.opencode.defaultModel, mode: DEFAULT_RUN_MODE })))
            const s = sessions.create('opencode', '真实 CLI 测试')
            const sent = await orchestrator.send({ sessionId: s.id, text: '你好，请只回复：真实Dawnstack接入成功' })
            let bot = undefined as ReturnType<typeof messageRepo.get>
            for (let i = 0; i < 480; i++) {
              const m = messageRepo.get(sent.assistantMessageId)
              if (m && m.status !== 'running') { bot = m; break }
              await wait(100)
            }
            console.log('[smoke] real opencode:', JSON.stringify({ status: bot?.status, model: bot?.model, content: (bot?.content || '').slice(0, 80), steps: bot?.steps?.length, think: bot?.thinkCount, calls: bot?.callCount, durationMs: bot?.durationMs, error: bot?.errorMsg }))
            await wait(500)
            await shot('real-opencode.png')
          } catch (e) {
            console.error('[smoke] real failed', e)
          }
        } else         if (scenario === '7') {
          try {
            win.focus()
            await js(`document.querySelector('[data-nav="menu"]').click()`)
            await wait(500)
            await js(`[...document.querySelectorAll('.pop-item')].find(b => b.textContent.includes('环境检测')).click()`)
            await wait(700)
            await shot('probe-01-env.png')
            await js(`[...document.querySelectorAll('.modal button')].find(b => b.textContent.trim() === '探测协议').click()`)
            await wait(1100)
            await shot('probe-02-report.png')
            console.log('[smoke] probe ui:', await js(`document.body.innerText.includes('协议探测结果') && document.body.innerText.includes('演示模拟模式')`))
          } catch (e) {
            console.error('[smoke] probe ui failed', e)
          }
        } else         if (scenario === '6') {
          const setVal = (selector: string, value: string): Promise<unknown> =>
            js(`(() => { const el = document.querySelector(${JSON.stringify(selector)}); if (!el) return 'missing'; const proto = el.tagName === 'TEXTAREA' ? window.HTMLTextAreaElement.prototype : window.HTMLInputElement.prototype; const setter = Object.getOwnPropertyDescriptor(proto, 'value').set; setter.call(el, ${JSON.stringify(value)}); el.dispatchEvent(new Event('input', { bubbles: true })); return 'ok'; })()`)
          try {
            win.focus()
            // 知识库导航节点已屏蔽：冒烟改为只验证知识库数据层 IPC（KnowledgeService 保留），不再点击导航/页面。
            console.log('[smoke] kb nav hidden:', await js(`!document.querySelector('[data-nav="kb"]')`))
            assertSmoke('kb nav hidden', Boolean(await js(`!document.querySelector('[data-nav="kb"]')`)), 'data-nav=kb must be absent')
            const addRes = await js(`(async () => { try { const c = await window.opc.invoke('kb:add', { title: '缓存规范', content: '本地缓存需要设置 TTL 与容量上限，并记录命中率。缓存规范与 TTL 说明。' }); return c.ok ? 'ok' : JSON.stringify(c); } catch (e) { return 'ERR:' + String(e); } })()`)
            console.log('[smoke] kb add:', addRes)
            const editRes = await js(`(async () => { try { const l = await window.opc.invoke('kb:list'); const id = l.data[0].id; const r = await window.opc.invoke('kb:update', { id, title: '缓存规范（已编辑）', content: '本地缓存需要设置 TTL 与容量上限，并记录命中率。缓存规范与 TTL 说明。', tags: ['架构', '缓存'] }); return r.ok ? 'ok' : JSON.stringify(r); } catch (e) { return 'ERR:' + String(e); } })()`)
            console.log('[smoke] kb edit:', editRes)
            await wait(500)
            const searchRes = await js(`(async () => { try { const r = await window.opc.invoke('kb:search', { query: '缓存规范' }); return JSON.stringify({ count: r.data?.length, first: r.data?.[0]?.title, score: r.data?.[0]?.score }); } catch (e) { return 'ERR:' + String(e); } })()`)
            console.log('[smoke] kb search:', searchRes)
            await shot('kb-01.png')
            const kbImportDir = path.join(smokeDir, 'kb-import-folder')
            fs.mkdirSync(kbImportDir, { recursive: true })
            fs.writeFileSync(path.join(kbImportDir, 'smoke-notebook.md'), '# 批量导入笔记\n这是通过文件夹批量导入的知识内容，包含 架构 关键词。', 'utf8')
            const kbPreviewBefore = await js(`(async () => { try { const r = await window.opc.invoke('kb:previewDir', { path: ${JSON.stringify(kbImportDir)} }); return JSON.stringify({ total: r.data?.total, newCount: r.data?.newCount, duplicateCount: r.data?.duplicateCount, skipCount: r.data?.skipCount, first: r.data?.items?.[0]?.title }); } catch (e) { return 'ERR:' + String(e); } })()`)
            console.log('[smoke] kb preview before:', kbPreviewBefore)
            const kbImportRes = await js(`(async () => { try { const r = await window.opc.invoke('kb:importDir', { path: ${JSON.stringify(kbImportDir)} }); return JSON.stringify(r); } catch (e) { return 'ERR:' + String(e); } })()`)
            const kbPreviewAfter = await js(`(async () => { try { const r = await window.opc.invoke('kb:previewDir', { path: ${JSON.stringify(kbImportDir)} }); return JSON.stringify({ total: r.data?.total, newCount: r.data?.newCount, duplicateCount: r.data?.duplicateCount }); } catch (e) { return 'ERR:' + String(e); } })()`)
            console.log('[smoke] kb preview after:', kbPreviewAfter)
            console.log('[smoke] kb import folder:', kbImportRes)
            const kbImportAgain = await js(`(async () => { try { const r = await window.opc.invoke('kb:importDir', { path: ${JSON.stringify(kbImportDir)} }); return JSON.stringify(r); } catch (e) { return 'ERR:' + String(e); } })()`)
            console.log('[smoke] kb import dedup:', kbImportAgain)
            const kbMergedRes = await js(`(async () => { try { const r = await window.opc.invoke('kb:exportMerged', { path: ${JSON.stringify(path.join(smokeDir, 'kb-export-merged'))} }); return JSON.stringify(r); } catch (e) { return 'ERR:' + String(e); } })()`)
            const tmr = JSON.parse(String(kbMergedRes)) as { ok?: boolean; data?: { file: string; count: number } }
            console.log('[smoke] kb export merged:', kbMergedRes, 'fileExists=', tmr.data?.file ? fs.existsSync(tmr.data.file) : false)
            const kbExportRes = await js(`(async () => { try { const r = await window.opc.invoke('kb:exportAll', { path: ${JSON.stringify(path.join(smokeDir, 'kb-export'))} }); return JSON.stringify(r); } catch (e) { return 'ERR:' + String(e); } })()`)
            const texp = JSON.parse(String(kbExportRes)) as { ok?: boolean; data?: { dir: string; count: number } }
            console.log('[smoke] kb export all:', kbExportRes, 'dirExists=', texp.data?.dir ? fs.existsSync(texp.data.dir) : false)
            await shot('kb-04-batch.png')
            await shot('kb-03-chat.png')
          } catch (e) {
            console.error('[smoke] kb failed', e)
          }
        } else         if (scenario === '5') {
          try {
            win.focus()
            await js(`document.querySelector('[data-nav="flow"]').click()`)
            await wait(900)
            await shot('flow-01.png')
            console.log('[smoke] flow page:', await js(`document.body.innerText.includes('每日工作汇总') && document.body.innerText.includes('运行工作流')`))
            await js(`[...document.querySelectorAll('button')].find(b => b.textContent.includes('运行工作流')).click()`)
            await wait(11000)
            await shot('flow-02.png')
            console.log('[smoke] flow done:', await js(`document.body.innerText.includes('最近运行：每日工作汇总 · 成功')`))
            await js(`document.querySelector('[data-nav="chat"]').click()`)
            await wait(900)
            console.log('[smoke] flow sessions:', await js(`document.body.innerText.includes('工作流·每日工作汇总')`))
            await shot('flow-03-sessions.png')
          } catch (e) {
            console.error('[smoke] flow failed', e)
          }
        } else         if (scenario === '3' && smokeCloud) {
          try {
            await cloud.login(smokeCloud, smokeCloudUser, smokeCloudPassword)
            const s = sessions.create('deveco', '设备A同步测试')
            const sent = await orchestrator.send({ sessionId: s.id, text: '设备A的同步消息' })
            const waitMsg = async (id: string): Promise<{ status: string; content: string } | undefined> => {
              for (let i = 0; i < 240; i++) {
                const m = messageRepo.get(id)
                if (m && m.status !== 'running') return m
                await wait(50)
              }
              return messageRepo.get(id)
            }
            const bot = await waitMsg(sent.assistantMessageId)
            console.log('[smoke] deviceA message:', bot?.status, (bot?.content || '').slice(0, 24))
            const res = await cloud.syncNow()
            console.log('[smoke] deviceA sync:', JSON.stringify(res))
            await wait(400)
            await shot('deviceA.png')
          } catch (e) {
            console.error('[smoke] deviceA failed', e)
          }
        } else if (scenario === '4' && smokeCloud) {
          try {
            await cloud.login(smokeCloud, smokeCloudUser, smokeCloudPassword)
            const res = await cloud.syncNow()
            console.log('[smoke] deviceB sync:', JSON.stringify(res))
            const found = sessionRepo.list('设备A同步测试')
            const msgs = found[0] ? messageRepo.listAllBySession(found[0].id) : []
            console.log('[smoke] deviceB imported:', found.length, msgs.length, msgs.map((m) => `${m.role}:${m.content.slice(0, 12)}`).join(' | '))
            await wait(400)
            await shot('deviceB.png')
          } catch (e) {
            console.error('[smoke] deviceB failed', e)
          }
        } else if (scenario === '2' && smokeCloud) {
          const cloudUrl = smokeCloud
          const setInput = (selector: string, value: string): Promise<unknown> =>
            js(`(() => { const el = document.querySelector(${JSON.stringify(selector)}); if (!el) return 'missing'; const proto = el.tagName === 'TEXTAREA' ? window.HTMLTextAreaElement.prototype : window.HTMLInputElement.prototype; const setter = Object.getOwnPropertyDescriptor(proto, 'value').set; setter.call(el, ${JSON.stringify(value)}); el.dispatchEvent(new Event('input', { bubbles: true })); return 'ok'; })()`)
          win.focus()
          await js(`document.querySelector('[data-nav="team"]').click()`)
          await wait(900)
          await shot('cloud-01-setup.png')
          console.log('[smoke] setup:', await js(`document.body.innerText.includes('开启云端协作')`))
          await setInput('.card .form-row input[type="text"]', cloudUrl)
          await wait(250)
          await js(`[...document.querySelectorAll('button')].find(b => b.textContent.includes('开启云端')).click()`)
          await wait(900)
          await setInput('input[placeholder="请输入用户名"]', smokeCloudUser)
          await setInput('input[type="password"]', smokeCloudPassword)
          await wait(250)
          await js(`[...document.querySelectorAll('button')].find(b => b.textContent.trim() === '登录').click()`)
          await wait(1800)
          await shot('cloud-02-teams.png')
          console.log('[smoke] teams:', await js(`document.body.innerText.includes('Dawnstack演示团队')`))
          await js(`(() => { const sel = document.querySelector('#share-session-select'); if (!sel || sel.options.length < 2) return 'no-select'; const setter = Object.getOwnPropertyDescriptor(window.HTMLSelectElement.prototype, 'value').set; setter.call(sel, sel.options[1].value); sel.dispatchEvent(new Event('change', { bubbles: true })); return sel.options[1].textContent; })()`)
          await wait(300)
          await js(`[...document.querySelectorAll('button')].find(b => b.textContent.trim() === '共享').click()`)
          await wait(1400)
          await shot('cloud-03-shared.png')
          await js(`document.querySelector('.cloud-col-main .team-row.clickable')?.click()`)
          await wait(1000)
          await js(`[...document.querySelectorAll('button')].find(b => b.textContent.includes('生成分享链接')).click()`)
          await wait(900)
          await shot('cloud-04-detail.png')
          // 实时评论验证：以第二位成员身份通过后端 REST 发表评论，验证客户端通过 STOMP 收到广播并自动追加。
          // 该成员凭据同样只由环境变量提供，未设置时跳过。
          try {
            const peerUser = String(process.env.QS_SMOKE_CLOUD_PEER_USERNAME || '').trim()
            const peerPassword = String(process.env.QS_SMOKE_CLOUD_PEER_PASSWORD || '')
            const peerLogin = peerUser && peerPassword
              ? (await (await fetch(cloudUrl + '/api/v1/auth/login', {
                  method: 'POST',
                  headers: { 'Content-Type': 'application/json' },
                  body: JSON.stringify({ username: peerUser, password: peerPassword })
                })).json()) as { data?: { accessToken?: string } }
              : null
            const peerToken = peerLogin?.data?.accessToken
            if (peerToken) {
              const teams = (await (await fetch(cloudUrl + '/api/v1/teams', { headers: { Authorization: 'Bearer ' + peerToken } })).json()) as { data?: { id: number }[] }
              const tid = teams.data?.[0]?.id
              const ss = (await (await fetch(cloudUrl + `/api/v1/teams/${tid}/sessions`, { headers: { Authorization: 'Bearer ' + peerToken } })).json()) as { data?: { id: number }[] }
              const sid = ss.data?.[0]?.id
              if (sid) {
                await fetch(cloudUrl + `/api/v1/sessions/${sid}/comments`, {
                  method: 'POST',
                  headers: { Authorization: 'Bearer ' + peerToken, 'Content-Type': 'application/json' },
                  body: JSON.stringify({ content: '实时评论来自第二位成员（WebSocket 推送）' })
                })
              }
            }
          } catch (e) {
            console.error('[smoke] realtime seed comment failed', e)
          }
          await wait(1600)
          console.log('[smoke] realtime:', await js(`document.body.innerText.includes('实时评论来自第二位成员')`))
          await shot('cloud-04b-realtime.png')
          const uploadFile = path.join(smokeDir, 'cloud-upload-smoke.md')
          fs.writeFileSync(uploadFile, '# Dawnstack smoke upload\n', 'utf8')
          const uploadRes = await js(`(async () => { try { const r = await window.opc.invoke('cloud:uploadFile', { path: ${JSON.stringify(uploadFile)} }); return JSON.stringify(r); } catch (e) { return 'ERR:' + String(e); } })()`)
          console.log('[smoke] upload:', uploadRes)
          await setInput('input[placeholder="写下评论…"]', '端到端冒烟评论：共享内容已确认')
          await wait(250)
          await js(`[...document.querySelectorAll('button')].find(b => b.textContent.trim() === '发送').click()`)
          await wait(1000)
          await shot('cloud-05-comment.png')
          console.log('[smoke] comment:', await js(`document.body.innerText.includes('端到端冒烟评论')`))
          await js(`[...document.querySelectorAll('button')].find(b => b.textContent.includes('立即同步')).click()`)
          await wait(1800)
          await shot('cloud-06-sync.png')
          console.log('[smoke] sync:', await js(`(document.body.innerText.split('已推送')[1] || '').slice(0, 90)`))
          await js(`[...document.querySelectorAll('button')].find(b => b.textContent.includes('刷新审计'))?.click()`)
          await wait(1000)
          console.log('[smoke] audit:', await js(`document.body.innerText.includes('COMMENT_ADD') && document.body.innerText.includes('SHARE_CREATE') && document.body.innerText.includes('SESSION_SHARE')`))
          await shot('cloud-07-audit.png')
          const kbRes = await js(`(async () => { try { const s = await window.opc.invoke('cloud:kbSave', { teamId: 1, title: '团队缓存规范', content: '团队共享：本地缓存需要设置 TTL 与容量上限。', tags: ['规范', '缓存'] }); if (!s.ok) return JSON.stringify(s); const l = await window.opc.invoke('cloud:kbList', { teamId: 1 }); const q = await window.opc.invoke('cloud:kbSearch', { teamId: 1, query: '缓存' }); return JSON.stringify({ saved: !!s.data?.id, list: l.data?.length, hits: q.data?.length, hitTitle: q.data?.[0]?.title }); } catch (e) { return 'ERR:' + String(e); } })()`)
          console.log('[smoke] team kb api:', kbRes)
          const kbVerRes = await js(`(async () => { try { const l = await window.opc.invoke('cloud:kbList', { teamId: 1 }); const doc = l.data[0]; const u = await window.opc.invoke('cloud:kbSave', { teamId: 1, id: doc.id, title: '团队缓存规范 V2', content: '更新内容：TTL 延长至 24 小时。', tags: ['规范', '缓存'], note: '补充 V2 说明' }); if (!u.ok) return JSON.stringify(u); const vs = await window.opc.invoke('cloud:kbVersions', { teamId: 1, docId: doc.id }); const first = vs.data[vs.data.length - 1]; const d = await window.opc.invoke('cloud:kbVersion', { teamId: 1, docId: doc.id, versionId: first.id }); const r = await window.opc.invoke('cloud:kbRestore', { teamId: 1, docId: doc.id, versionId: first.id }); return JSON.stringify({ versions: vs.data.length, firstNote: vs.data[0]?.note, detailTitle: d.data?.title, restoredTitle: r.data?.title }); } catch (e) { return 'ERR:' + String(e); } })()`)
          console.log('[smoke] team kb versions:', kbVerRes)
          const polRes = await js(`(async () => { try { const a = await window.opc.invoke('cloud:kbPolicy', { teamId: 1, policy: 'ADMIN_CREATOR' }); const b = await window.opc.invoke('cloud:kbPolicy', { teamId: 1, policy: 'ALL' }); return JSON.stringify({ set: a.ok ? a.data?.kbEditPolicy : a.error?.message, back: b.ok ? b.data?.kbEditPolicy : b.error?.message }); } catch (e) { return 'ERR:' + String(e); } })()`)
          console.log('[smoke] team kb policy:', polRes)
          await js(`document.querySelector('.cloud-col .team-row.clickable')?.click()`)
          await wait(1100)
          // 知识库节点已屏蔽：团队页不再渲染「团队知识库」区块，此处断言该区块的所有可见痕迹均不存在。
          const teamKbUi = JSON.parse(
            String(
              await js(
                `JSON.stringify({ hasTeamKbText: document.body.innerText.includes('团队知识库'), hasTeamKbHeading: [...document.querySelectorAll('h3')].some((h) => (h.textContent || '').includes('团队知识库')), hasSaveLocalBtn: [...document.querySelectorAll('button')].some((b) => b.textContent.trim() === '存本地'), hasShareOption: [...document.querySelectorAll('option')].some((o) => (o.textContent || '').includes('选择本地知识库文档共享到团队')), hasTeamKbCard: !!document.querySelector('.team-kb-card') })`
              )
            )
          ) as { hasTeamKbText: boolean; hasTeamKbHeading: boolean; hasSaveLocalBtn: boolean; hasShareOption: boolean; hasTeamKbCard: boolean }
          const teamKbHidden = !teamKbUi.hasTeamKbText && !teamKbUi.hasTeamKbHeading && !teamKbUi.hasSaveLocalBtn && !teamKbUi.hasShareOption && !teamKbUi.hasTeamKbCard
          console.log('[smoke] team kb ui:', JSON.stringify({ hidden: teamKbHidden, ...teamKbUi }))
          assertSmoke('team kb ui hidden', teamKbHidden, teamKbUi)
          await js(`[...document.querySelectorAll('button')].find(b => b.textContent.trim() === '存本地')?.click()`)
          await wait(900)
          const localKbTitles = await js(`(async () => { try { const l = await window.opc.invoke('kb:list'); return JSON.stringify((l.data || []).map(d => d.title)); } catch (e) { return 'ERR:' + String(e); } })()`)
          console.log('[smoke] team kb to local:', localKbTitles)
          await shot('cloud-08-teamkb.png')
        } else if (process.env.QS_SMOKE_SCENARIO === '1') {
          const state = async (label: string): Promise<unknown> => {
            const r = await js(`JSON.stringify({ head: (document.querySelector('.main-head')?.innerText || '').replace(/\\n/g, ' '), title: (document.querySelector('.module-title')?.textContent || ''), modal: !!document.querySelector('.modal-card, .modal'), sessions: document.querySelectorAll('.sess-item').length, botMsgs: document.querySelectorAll('.msg-assistant').length })`)
            console.log('[smoke]', label, r)
            return r
          }
          win.focus()
          // 默认发布冒烟必须直接覆盖本次屏蔽的核心可见结果，不能只依赖 scenario=12 / 6。
          const hiddenNav = JSON.parse(
            String(
              await js(
                `JSON.stringify({ nav: !!document.querySelector('[data-nav="kb"]'), railCount: document.querySelectorAll('.rail-nav .rail-btn').length, railItems: [...document.querySelectorAll('.rail-nav .rail-btn')].map((x) => x.getAttribute('data-nav')), railText: document.querySelector('.rail')?.textContent || '' })`
              )
            )
          ) as { nav: boolean; railCount: number; railItems: (string | null)[]; railText: string }
          const hiddenNavOk = !hiddenNav.nav && hiddenNav.railCount >= 5 && !hiddenNav.railItems.includes('kb') && !hiddenNav.railText.includes('知识库')
          console.log('[smoke] kb nav removed:', JSON.stringify(hiddenNav))
          assertSmoke('kb nav removed', hiddenNavOk, hiddenNav)
          await shot('kb-hidden-nav.png')
          await js(`document.querySelector('[data-nav="stats"]').click()`)
          await wait(900)
          await state('after-stats-click')
          await shot('stats.png')
          await js(`document.querySelector('[data-nav="chat"]').click()`)
          await wait(900)
          await js(`document.querySelector('button[title^="新建会话"]').click()`)
          await wait(900)
          await state('after-open-new-session')
          await shot('new-session.png')
          await js(`document.querySelector('[data-agent="opencode"]').click()`)
          await wait(350)
          await js(`(() => { const input = [...document.querySelectorAll('.new-session-modal input')].find((el) => el.placeholder && el.placeholder.includes('多引擎')); if (input) { const setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value').set; setter.call(input, '新建界面验证会话'); input.dispatchEvent(new Event('input', { bubbles: true })); } })()`)
          await wait(200)
          await js(`(() => { const btn = [...document.querySelectorAll('.new-session-modal .btn')].find((b) => b.textContent.includes('创建会话')); if (btn) btn.click(); })()`)
          await wait(1200)
          await state('after-create')
          await js(`(() => { const ta = document.querySelector('#composer-input'); const setter = Object.getOwnPropertyDescriptor(window.HTMLTextAreaElement.prototype, 'value').set; setter.call(ta, '帮我设计一个缓存方案'); ta.dispatchEvent(new Event('input', { bubbles: true })); })()`)
          await wait(500)
          await js(`document.querySelector('.send-btn').click()`)
          await wait(1200)
          await state('while-running')
          await shot('chat-running.png')
          for (let i = 0; i < 60; i++) {
            await wait(500)
            if (await js(`!!document.querySelector('.msg-assistant .msg-actions')`)) break
          }
          await state('after-done')
          await shot('chat-done.png')
          console.log(
            '[smoke] copy user message button:',
            await js(
              `JSON.stringify({ count: document.querySelectorAll('.msg-user .msg-copy-btn').length, title: document.querySelector('.msg-user .msg-copy-btn')?.getAttribute('title'), text: document.querySelector('.msg-user .msg-copy-btn')?.textContent?.trim() })`
            )
          )
          await js(`document.querySelector('.msg-user .msg-copy-btn')?.click()`)
          await wait(350)
          const smokeClipboard = await clipboard.readText()
          console.log(
            '[smoke] copy user message:',
            JSON.stringify({ clipboardMatches: smokeClipboard === '帮我设计一个缓存方案', clipboardLength: smokeClipboard.length })
          )
          await shot('chat-user-copy.png')
          await js(`document.querySelector('[data-toggle]')?.click()`)
          await wait(900)
          await state('after-expand')
          await shot('process.png')
          console.log(
            '[smoke] execution process rows:',
            await js(
              `JSON.stringify({ label: document.querySelector('.run-state')?.textContent, rows: document.querySelectorAll('.agent-proc-row').length, reasoning: document.querySelectorAll('.agent-proc-item[data-kind="reasoning"]').length, tools: document.querySelectorAll('.agent-proc-tool').length, titles: [...document.querySelectorAll('.agent-proc-title')].map((x) => x.textContent).slice(0, 8), summaries: [...document.querySelectorAll('.agent-proc-summary')].map((x) => x.textContent?.slice(0, 42)).slice(0, 6), inlineDetails: document.querySelectorAll('.agent-proc-reasoning, .agent-proc-detail').length })`
            )
          )
          await js(`document.querySelector('.agent-proc-item[data-kind="reasoning"] .agent-proc-row')?.click()`)
          await wait(250)
          await js(`document.querySelector('.agent-proc-tool .agent-proc-row')?.click()`)
          await wait(250)
          console.log(
            '[smoke] execution process expanded:',
            await js(
              `JSON.stringify({ reasoningOpen: !!document.querySelector('.agent-proc-reasoning .md'), reasoningTitle: document.querySelector('.agent-proc-reasoning .md')?.textContent?.slice(0, 30), toolOpen: !!document.querySelector('.agent-proc-detail'), sections: [...document.querySelectorAll('.agent-proc-detail .agent-proc-section-label')].map((x) => x.textContent), hasArgs: document.querySelector('.agent-proc-detail pre')?.textContent?.startsWith('{') || false })`
            )
          )
          await shot('process-details.png')
          await js(`document.querySelector('.run-summary[data-toggle]')?.click()`)
          await wait(350)
          await js(`document.querySelector('#btnMode')?.click()`)
          await wait(220)
          await js(
            `(() => { const el = [...document.querySelectorAll('.mode-pop .pop-item')].find((b) => b.textContent.includes('工作区内修改')); if (el) { el.dispatchEvent(new MouseEvent('mousedown', { bubbles: true })); el.click(); } })()`
          )
          await wait(300)
          await js(
            `(() => { const ta = document.querySelector('#composer-input'); if (!ta) return; const setter = Object.getOwnPropertyDescriptor(window.HTMLTextAreaElement.prototype, 'value').set; setter.call(ta, '今天做了什么'); ta.dispatchEvent(new Event('input', { bubbles: true })); })()`
          )
          await wait(250)
          await js(`document.querySelector('.send-btn')?.click()`)
          for (let i = 0; i < 100; i++) {
            await wait(500)
            const finished = await js(
              `document.querySelectorAll('.msg-assistant').length >= 2 && document.querySelectorAll('.msg-assistant')[1].querySelector('.run-state:not(.is-running)') !== null`
            )
            if (finished === true) break
          }
          await js(`document.querySelectorAll('.msg-assistant')[1]?.scrollIntoView({ block: 'start' })`)
          await wait(350)
          await shot('process-tools-collapsed.png')
          console.log(
            '[smoke] execution tools collapsed:',
            await js(
              `(() => { const m = document.querySelectorAll('.msg-assistant')[1]; if (!m) return 'NO_MSG'; return JSON.stringify({ label: m.querySelector('.run-state')?.textContent, rows: m.querySelectorAll('.agent-proc-row').length, reasoning: m.querySelectorAll('.agent-proc-item[data-kind="reasoning"]').length, tools: m.querySelectorAll('.agent-proc-tool').length, titles: [...m.querySelectorAll('.agent-proc-title')].map((x) => x.textContent), summaries: [...m.querySelectorAll('.agent-proc-summary')].map((x) => x.textContent?.slice(0, 50)).slice(0, 5), inlineDetails: m.querySelectorAll('.agent-proc-reasoning, .agent-proc-detail').length }); })()`
            )
          )
          await js(
            `(() => { const m = document.querySelectorAll('.msg-assistant')[1]; m?.querySelector('.run-summary[data-toggle]')?.click(); })()`
          )
          await wait(400)
          await js(`document.querySelectorAll('.msg-assistant')[1]?.querySelector('.agent-proc-tool .agent-proc-row')?.click()`)
          await wait(450)
          await js(`(() => { const m = document.querySelectorAll('.msg-assistant')[1]; if (!m) return; m.scrollIntoView({ block: 'start' }); const sc = document.querySelector('.chat-scroll'); if (sc) sc.scrollTop = Math.max(0, sc.scrollTop - 90); })()`)
          await wait(450)
          await shot('process-tools-details.png')
          console.log(
            '[smoke] execution tools expanded:',
            await js(
              `(() => { const m = document.querySelectorAll('.msg-assistant')[1]; if (!m) return 'NO_MSG'; return JSON.stringify({ rows: m.querySelectorAll('.agent-proc-row').length, openTools: m.querySelectorAll('.agent-proc-tool.is-open').length, labels: [...m.querySelectorAll('.agent-proc-tool.is-open .agent-proc-section-label')].map((x) => x.textContent), toolName: m.querySelector('.agent-proc-tool')?.getAttribute('data-tool'), hasRawArgs: m.querySelector('.agent-proc-tool.is-open pre')?.textContent?.trim().startsWith('{') || false }); })()`
            )
          )
          const mainWidthBefore = await js(
            `Math.round(document.querySelector('.chat-main')?.getBoundingClientRect().width || 0)`
          )
          await js(`document.querySelector('#btnSessionPanelCollapse')?.click()`)
          await wait(500)
          const mainWidthCollapsed = await js(
            `Math.round(document.querySelector('.chat-main')?.getBoundingClientRect().width || 0)`
          )
          console.log(
            '[smoke] session panel collapsed:',
            await js(
              `JSON.stringify({ hasPanel: !!document.querySelector('.sessions-panel'), hasRail: !!document.querySelector('.session-rail'), hasExpand: !!document.querySelector('#btnSessionPanelExpand'), hasNew: !!document.querySelector('#btnSessionRailNew'), stored: localStorage.getItem('dawnstack.sessionPanelOpen'), title: document.querySelector('.chat-title')?.textContent })`
            ),
            JSON.stringify({ before: mainWidthBefore, collapsed: mainWidthCollapsed })
          )
          await shot('sessions-collapsed.png')
          await js(`document.querySelector('#btnSessionPanelExpand')?.click()`)
          await wait(500)
          console.log(
            '[smoke] session panel expanded:',
            await js(
              `JSON.stringify({ hasPanel: !!document.querySelector('.sessions-panel'), hasRail: !!document.querySelector('.session-rail'), hasCollapse: !!document.querySelector('#btnSessionPanelCollapse'), stored: localStorage.getItem('dawnstack.sessionPanelOpen'), title: document.querySelector('.chat-title')?.textContent, sessions: document.querySelectorAll('.sess-item').length })`
            )
          )
          await shot('sessions-expanded.png')
          // 知识库导航节点已屏蔽：冒烟不再遍历 'kb' 页面入口。
          for (const key of ['engines', 'models', 'flow', 'settings']) {
            await js(`document.querySelector('[data-nav="${key}"]')?.click()`)
            await wait(900)
            await state(`page-${key}`)
            await shot(`dawnstack-${key}.png`)
          }
          await js(`([...document.querySelectorAll('.theme-option')].find((b) => b.textContent.includes('深色')))?.click()`)
          await wait(800)
          await shot('dawnstack-dark-settings.png')
          await js(`document.querySelector('[data-nav="chat"]').click()`)
          await wait(700)
          await shot('dawnstack-dark-chat.png')
          await js(`document.querySelector('[data-nav="settings"]').click()`)
          await wait(700)
          await js(`([...document.querySelectorAll('.theme-option')].find((b) => b.textContent.includes('浅色')))?.click()`)
          await wait(700)
          await js(`document.querySelector('[data-nav="chat"]').click()`)
          await wait(700)
          await shot('dawnstack-chat.png')
          // 团队页经「更多 → 协作空间」真实进入；验证团队知识库区块及其控件全部不可见。
          const menuReady = await js(
            `(() => { const b = document.querySelector('[data-nav="menu"]'); if (!b) return 'missing-menu-button'; b.click(); return 'clicked-menu-button'; })()`
          )
          await wait(400)
          const menuItems = await js(`JSON.stringify([...document.querySelectorAll('[data-menu]')].map((x) => x.getAttribute('data-menu')))`)
          const teamClick = await js(
            `(() => { const b = document.querySelector('[data-menu="team"]'); if (!b) return 'missing-team-menu-item'; b.click(); return 'clicked-team-menu-item'; })()`
          )
          console.log('[smoke] open team page:', JSON.stringify({ menuReady, menuItems, teamClick }))
          await wait(1200)
          const hiddenTeam = JSON.parse(
            String(
              await js(
                `JSON.stringify({ hasTeamPage: !!document.querySelector('.cloud-grid, .cloud-col') || !!document.querySelector('.module-title') && (document.querySelector('.module-title')?.textContent || '').includes('协作'), hasTeamKbText: document.body.innerText.includes('团队知识库'), hasSaveLocalBtn: [...document.querySelectorAll('button')].some((b) => (b.textContent || '').trim() === '存本地'), hasShareOption: [...document.querySelectorAll('option')].some((o) => (o.textContent || '').includes('选择本地知识库文档共享到团队')), hasTeamKbCard: !!document.querySelector('.team-kb-card') })`
              )
            )
          ) as { hasTeamPage: boolean; hasTeamKbText: boolean; hasSaveLocalBtn: boolean; hasShareOption: boolean; hasTeamKbCard: boolean }
          const hiddenTeamOk = hiddenTeam.hasTeamPage && !hiddenTeam.hasTeamKbText && !hiddenTeam.hasSaveLocalBtn && !hiddenTeam.hasShareOption && !hiddenTeam.hasTeamKbCard
          console.log('[smoke] team kb ui:', JSON.stringify({ hidden: hiddenTeamOk, ...hiddenTeam }))
          assertSmoke('team kb ui hidden', hiddenTeamOk, hiddenTeam)
          await shot('kb-hidden-team.png')
        }
        log.info('[smoke] captured screenshots in', smokeDir)
      } catch (e) {
        console.error('[smoke] failed', e)
      }
      reportSmokeFailures()
      app.quit()
    })
  }

  function setupLoginSmoke(win: BrowserWindow): void {
    const smokeDir = process.env.QS_SMOKE_DIR
    if (!smokeDir) return
    win.webContents.once('did-finish-load', async () => {
      const wait = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms))
      const js = (code: string): Promise<unknown> => win.webContents.executeJavaScript(code, true)
      try {
        fs.mkdirSync(smokeDir, { recursive: true })
        await wait(1200)
        let smokeUser = String(process.env.QS_SMOKE_USERNAME || '').trim()
        let smokePassword = String(process.env.QS_SMOKE_PASSWORD || '')
        if (!smokePassword) {
          // 全新隔离的冒烟目录会生成随机首次登录口令；从用户数据目录读取，不在源码中内置。
          const credentialText = fs.readFileSync(path.join(smokeDir, 'userdata', 'first-login.txt'), 'utf8')
          const userMatch = /^用户名：(.+)$/m.exec(credentialText)
          const passMatch = /^初始口令：(.+)$/m.exec(credentialText)
          if (userMatch) smokeUser = userMatch[1].trim()
          if (passMatch) smokePassword = passMatch[1].trim()
        }
        if (!smokeUser || !smokePassword) throw new Error('未找到首次登录凭据，且未设置 QS_SMOKE_USERNAME / QS_SMOKE_PASSWORD')
        const smokeUserArg = JSON.stringify(smokeUser)
        const smokePasswordArg = JSON.stringify(smokePassword)
        const img = await win.webContents.capturePage()
        fs.writeFileSync(path.join(smokeDir, 'login.png'), img.toPNG())
        console.log(
          '[smoke] login window:',
          await js(
            `JSON.stringify({ title: document.querySelector('.login-title')?.textContent, hasLogo: !!document.querySelector('.login-logo'), hasName: document.body.innerText.includes('Dawnstack'), hasUser: !!document.querySelector('#loginUser'), hasPass: !!document.querySelector('#loginPass'), hasLoginBtn: !!document.querySelector('#loginSubmit'), hasQr: !!document.querySelector('#loginQr'), hint: document.querySelector('.login-hint')?.textContent })`
          )
        )
        if (await js(`!!document.querySelector('#loginProvenanceBlocked')`)) {
          console.log(
            '[smoke] provenance login blocked:',
            await js(
              `window.opc.invoke('auth:login', { username: ${smokeUserArg}, password: ${smokePasswordArg} }).then((r) => JSON.stringify(r)).catch((e) => 'ERR:' + String(e))`
            )
          )
          return
        }
        await js(
          `(() => { const set = (sel, v) => { const el = document.querySelector(sel); const d = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value').set; d.call(el, v); el.dispatchEvent(new Event('input', { bubbles: true })); }; set('#loginUser', ${smokeUserArg}); set('#loginPass', ${smokePasswordArg}); document.querySelector('#loginSubmit').click(); })()`
        )
      } catch (e) {
        console.error('[smoke] login automation failed', e)
      }
    })
  }

  // ---- 启动入口：更新重启后使用一次性自动登录标记直接进入主界面 ----
  const autoUser = process.env.QS_SMOKE_DIR ? null : consumeAutoLogin()
  if (autoUser) {
    currentUser = autoUser
    sessions.claimLegacySessions(autoUser.username)
    void bundlePromise.then(() => {
      if (!mainWin || mainWin.isDestroyed()) openMainWindow()
    })
  } else {
    openLoginWindow(true)
  }
}

app.on('window-all-closed', () => {
  if (process.platform !== 'darwin') app.quit()
})

app.on('activate', () => {
  const { BrowserWindow } = require('electron')
  if (BrowserWindow.getAllWindows().length === 0) {
    void start()
  }
})
