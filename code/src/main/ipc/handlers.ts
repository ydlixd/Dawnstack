import { ipcMain, dialog, shell, app, BrowserWindow } from 'electron'
import path from 'node:path'
import fs from 'node:fs'
import { randomUUID } from 'node:crypto'
import { z } from 'zod'
import { IPC } from '@shared/ipc'
import type { AgentKey, AttachmentRef, AuthUser, GroupChatAttachment, IpcResult, ReleasePlatform, Settings } from '@shared/types'
import { AGENTS, AGENT_KEYS, AGENT_LIST } from '@shared/agents'
import { resolveNewSessionModel } from '@shared/models'
import { MAX_GROUP_MEMBERS } from '@shared/group-roles'
import {
  GROUP_IMAGE_EXTENSIONS,
  MAX_GROUP_ATTACHMENTS,
  MAX_GROUP_FILE_BYTES,
  MAX_GROUP_IMAGE_BYTES,
  MAX_GROUP_IMAGE_DATA_URL_CHARS,
  groupImageMime,
  isAllowedGroupImageDataUrl
} from '@shared/group-attachments'
import { provenanceLoginBlock } from '@shared/provenance'
import { isDeniedOpenExt, isUnsafeOpenPath, openTargetExt } from '@shared/local-open-policy'
import { customModelsPatchSchema } from './custom-models-schema'
import type { ProvenanceService } from '../services/provenance.service'
import type { AgentInstallService } from '../services/agent-install.service'
import { adoptDetectedPaths } from '../services/agent-install.service'
import { StatsService } from '../services/stats.service'
import { authenticateAccount, registerDownloadAccountOnline } from '../services/auth.service'
import { testCustomModelConnection } from '../services/custom-model-test.service'
import type { UpdateService } from '../services/update.service'
import type { DiagnosticsService } from '../services/diagnostics.service'
import { AppError, toErrorPayload } from '@shared/errors'
import type { AdapterRegistry } from '../adapters/registry'
import type { SessionService } from '../services/session.service'
import type { MessageOrchestrator } from '../services/orchestrator'
import type { NotificationService } from '../services/notification.service'
import type { SettingsService } from '../services/settings.service'
import type { ExportService } from '../services/export.service'
import type { CloudService } from '../services/cloud.service'
import type { WorkflowService, WorkflowInput } from '../services/workflow.service'
import type { ReleaseService } from '../services/release.service'
import type { GroupChatService } from '../services/group-chat.service'
import type { BotService } from '../services/bot.service'
import type { KnowledgeService } from '../services/knowledge.service'
import type { ProbeService } from '../services/probe.service'
import type { WechatShareService } from '../services/wechat-share.service'
import type { MessageRepo } from '../storage/repositories'
import { PickGrantRegistry } from '../utils/pick-grants'
// add by ydlixd 2026-12-23: 安全修复（窗口外链白名单），与 window.ts 共用同一外部链接白名单
import { isAllowedExternalUrl } from '../utils/external-url'

export interface HandlerDeps {
  registry: AdapterRegistry
  sessions: SessionService
  orchestrator: MessageOrchestrator
  groupChat: GroupChatService
  notifications: NotificationService
  settings: SettingsService
  exporter: ExportService
  cloud: CloudService
  workflow: WorkflowService
  bot: BotService
  /** 仅本地开发/本地安装构建提供；正式发布构建中不存在 */
  release?: ReleaseService
  knowledge: KnowledgeService
  probe: ProbeService
  wechat: WechatShareService
  installer: AgentInstallService
  update: UpdateService
  diagnostics: DiagnosticsService
  provenance: ProvenanceService
  onLoginSuccess?: (account: AuthUser, opts?: { skipUpdate?: boolean }) => void | Promise<void>
  /** 登录 / 注册成功后按“记住密码”选项写入或清除本机加密凭据。 */
  onRememberLogin?: (username: string, password: string) => void | Promise<void>
  onForgetRememberedLogin?: () => void | Promise<void>
  onLogout?: () => void
  onSettingsChanged?: (next: Settings, prev: Settings) => void
  getCurrentUser?: () => AuthUser | null
  messages: MessageRepo
  getWindow: () => BrowserWindow | null
}

const agentKeySchema = z.enum(AGENT_KEYS as [AgentKey, ...AgentKey[]])
const activeAgentKeys = new Set<string>(AGENT_KEYS)

function pickAgentRecord<T>(raw: Record<string, T> | undefined): Partial<Record<AgentKey, T>> {
  const out: Partial<Record<AgentKey, T>> = {}
  if (!raw) return out
  for (const key of AGENT_KEYS) {
    if (Object.prototype.hasOwnProperty.call(raw, key)) out[key] = raw[key]
  }
  return out
}

// add by ydlixd 2026-12-23: 安全修复（敏感凭据暴露给渲染层）。
// 返回给渲染层的设置不再携带已解密的明文 API Key，仅保留 apiKeyState 状态；
// 渲染层保存时 apiKey 留空，由 settingsSet 按 id 回填主进程中已保存的密钥，
// 这样即使渲染层被 XSS 注入也无法通过 IPC 读取全部自定义模型密钥。
function redactSettingsSecrets(settings: Settings): Settings {
  return {
    ...settings,
    customModels: (settings.customModels || []).map((c) => (c.apiKey ? { ...c, apiKey: '' } : c))
  }
}

/**
 * 生成 PDF 渲染用的 HTML。
 * 正常情况下 exportReport/exportStep 一定返回 html（由 MarkdownIt({ html: false }) 渲染，安全）；
 * 若因异常路径缺失 html，则对纯文本做完整的五字符 HTML 转义后包裹，避免半转义导致的注入。
 */
function reportHtmlForPdf(res: { content: string; html?: string }): string {
  if (res.html) return res.html
  const escaped = String(res.content || '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;')
  return `<pre style="white-space:pre-wrap;word-break:break-word">${escaped}</pre>`
}

export function registerIpc(deps: HandlerDeps): void {
  const stats = new StatsService(deps.sessions, deps.messages)
  const pickGrants = new PickGrantRegistry()
  // add by ydlixd 2026-12-23: 安全修复（IPC 缺少 sender 校验），
  // 仅接受来自应用自身页面（开发态 Vite origin / 打包态 file:// 且挂载主 preload 的窗口）的 IPC 调用。
  const isTrustedSender = (sender: Electron.WebContents): boolean => {
    if (!BrowserWindow.fromWebContents(sender)) return false
    const url = sender.getURL()
    const devUrl = process.env['ELECTRON_RENDERER_URL']
    if (devUrl) {
      try {
        return new URL(url).origin === new URL(devUrl).origin
      } catch {
        return false
      }
    }
    return url.startsWith('file://')
  }
  const handle = <T>(channel: string, fn: (payload: unknown) => T | Promise<T>): void => {
    ipcMain.handle(channel, async (e, payload): Promise<IpcResult<T>> => {
      if (!isTrustedSender(e.sender)) {
        return { ok: false, error: { code: 'FORBIDDEN', message: '不受信任的调用来源' } }
      }
      try {
        const data = await fn(payload)
        return { ok: true, data }
      } catch (err) {
        return { ok: false, error: toErrorPayload(err) }
      }
    })
  }

  // 登录窗口根据登录 / 注册表单内容自适应高度（uiScale 由 webContents zoomFactor 体现）。
  ipcMain.handle(IPC.windowSetLoginHeight, (e, payload) => {
    const win = BrowserWindow.fromWebContents(e.sender)
    if (!win || win.isDestroyed()) return null
    const wanted = Number(payload && typeof payload === 'object' ? (payload as { height?: unknown }).height : 0)
    if (!Number.isFinite(wanted) || wanted <= 0) return null
    const zoom = Math.max(0.8, Math.min(1.3, Number(e.sender.getZoomFactor?.()) || 1))
    const width = win.getContentSize()[0]
    const height = Math.max(320, Math.min(760, Math.round(wanted * zoom)))
    if (win.getContentSize()[1] !== height) win.setContentSize(width, height, true)
    return { height }
  })

  handle(IPC.authLogin, async (p) => {
    const req = z
      .object({
        username: z.string().min(1).max(254),
        password: z.string().min(1).max(128),
        skipUpdate: z.boolean().optional(),
        remember: z.boolean().optional()
      })
      .parse(p)
    const provenance = await deps.provenance.get()
    const blocked = provenanceLoginBlock(provenance)
    if (blocked) throw new AppError(blocked.code, blocked.message)
    const result = await authenticateAccount(req.username, req.password)
    const account = result.account
    if (!account) {
      throw new AppError(
        'INVALID_INPUT',
        result.remoteError
          ? `无法使用在线账号校验服务（${result.remoteError}）。可改用本机账号登录。`
          : `账号或密码错误。本机账号请使用首次启动时生成的用户名与初始口令（见用户数据目录 first-login.txt）；当前客户端 v${app.getVersion()}。`
      )
    }
    if (req.remember) await deps.onRememberLogin?.(req.username, req.password)
    else if (req.remember === false) await deps.onForgetRememberedLogin?.()
    await deps.onLoginSuccess?.(
      { username: account.username, displayName: account.displayName },
      { skipUpdate: req.skipUpdate === true }
    )
    return { username: account.username, displayName: account.displayName }
  })

  handle(IPC.authRegister, async (p) => {
    const req = z
      .object({
        nickname: z.string().trim().min(1).max(32),
        email: z.string().trim().max(254),
        password: z.string().min(8).max(128),
        skipUpdate: z.boolean().optional(),
        remember: z.boolean().optional()
      })
      .parse(p)
    const provenance = await deps.provenance.get()
    const blocked = provenanceLoginBlock(provenance)
    if (blocked) throw new AppError(blocked.code, blocked.message)
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(req.email)) throw new AppError('INVALID_INPUT', '请输入有效的邮箱地址')
    if (req.nickname.length < 1 || req.nickname.length > 32 || /[\u0000-\u001f\u007f]/.test(req.nickname)) {
      throw new AppError('INVALID_INPUT', '用户名长度需为 1–32 个字符，且不能包含控制字符')
    }
    if (req.password.length < 8 || req.password.length > 128) throw new AppError('INVALID_INPUT', '密码长度需为 8–128 个字符')
    let account
    try {
      account = await registerDownloadAccountOnline(req)
    } catch (err) {
      throw new AppError('INVALID_INPUT', err instanceof Error ? err.message : '注册失败，请稍后重试')
    }
    if (req.remember) await deps.onRememberLogin?.(account.username, req.password)
    else if (req.remember === false) await deps.onForgetRememberedLogin?.()
    await deps.onLoginSuccess?.(
      { username: account.username, displayName: account.displayName },
      { skipUpdate: req.skipUpdate === true }
    )
    return { username: account.username, displayName: account.displayName }
  })

  handle(IPC.authLogout, () => {
    deps.onLogout?.()
    return { ok: true }
  })

  handle(IPC.appBootstrap, () => ({
    user: deps.getCurrentUser?.() || null,
    agents: AGENT_LIST,
    statuses: deps.registry.getAllStatuses(),
    sessions: deps.sessions.list().map((s) => ({ ...s, running: deps.orchestrator.isRunning(s.id) })),
    notifications: deps.notifications.list(),
    settings: redactSettingsSecrets(deps.settings.get()),
    unread: deps.notifications.unread(),
    appVersion: app.getVersion()
  }))

  handle(IPC.appProvenance, () => deps.provenance.get())

  handle(IPC.sessionList, (p) => {
    const { keyword } = z.object({ keyword: z.string().optional() }).parse(p ?? {})
    return deps.sessions.list(keyword).map((s) => ({ ...s, running: deps.orchestrator.isRunning(s.id) }))
  })

  handle(IPC.sessionCreate, (p) => {
    const req = z
      .object({
        agentKey: agentKeySchema,
        title: z.string().optional(),
        model: z.string().optional(),
        workDir: z.string().max(500).optional()
      })
      .parse(p)
    const status = deps.registry.getStatus(req.agentKey)
    if (!status.online) {
      throw new AppError('AGENT_OFFLINE', `${AGENTS[req.agentKey]?.name || req.agentKey} 未安装或未通过环境检测，请先在环境检测中下载安装`)
    }
    const model = req.model || resolveNewSessionModel(deps.settings.get(), req.agentKey)
    return deps.sessions.create(req.agentKey, req.title, model, req.workDir)
  })

  handle(IPC.sessionRename, (p) => {
    const req = z.object({ id: z.string(), title: z.string() }).parse(p)
    return deps.sessions.rename(req.id, req.title)
  })

  handle(IPC.sessionPin, (p) => {
    const req = z.object({ id: z.string(), pinned: z.boolean() }).parse(p)
    return deps.sessions.setPinned(req.id, req.pinned)
  })

  handle(IPC.sessionSetModel, (p) => {
    const req = z.object({ id: z.string(), model: z.string().min(1) }).parse(p)
    return deps.sessions.setModel(req.id, req.model)
  })

  handle(IPC.sessionSetMode, (p) => {
    const req = z.object({ id: z.string(), mode: z.string().min(1) }).parse(p)
    return deps.sessions.setMode(req.id, req.mode)
  })

  handle(IPC.sessionSetWorkDir, (p) => {
    const req = z.object({ id: z.string(), workDir: z.string().max(1000) }).parse(p)
    return deps.sessions.setWorkDir(req.id, req.workDir)
  })

  handle(IPC.sessionDelete, async (p) => {
    const req = z.object({ id: z.string() }).parse(p)
    if (deps.orchestrator.isRunning(req.id)) await deps.orchestrator.stop(req.id)
    deps.sessions.delete(req.id)
  })

  handle(IPC.sessionBranch, (p) => {
    const req = z.object({ sessionId: z.string(), messageId: z.string() }).parse(p)
    return deps.sessions.branch(req.sessionId, req.messageId)
  })

  handle(IPC.messageList, (p) => {
    const req = z
      .object({ sessionId: z.string(), beforeSeq: z.number().int().optional(), limit: z.number().int().min(1).max(500).optional() })
      .parse(p)
    return deps.messages.listBySession(req.sessionId, req.limit ?? 200, req.beforeSeq)
  })

  handle(IPC.chatSend, (p) => {
    const req = z
      .object({
        sessionId: z.string(),
        text: z.string(),
    attachments: z
      .array(
        z.object({
          name: z.string().max(255),
          path: z.string().max(4096).optional(),
          size: z.number().nonnegative().max(1024 * 1024 * 1024).optional(),
          kind: z.enum(['image', 'file']).optional(),
          mime: z.string().max(120).optional(),
          dataUrl: z.string().max(MAX_GROUP_IMAGE_DATA_URL_CHARS).optional()
        })
      )
      .max(MAX_GROUP_ATTACHMENTS)
      .optional(),
        model: z.string().optional(),
        mode: z.string().optional()
      })
      .parse(p)
    for (const attachment of req.attachments || []) {
      if (attachment.path && !pickGrants.canRead(attachment.path)) {
        throw new AppError('INVALID_INPUT', '附件必须通过系统文件选择器选择')
      }
      if (attachment.dataUrl && !isAllowedGroupImageDataUrl(attachment.dataUrl)) {
        throw new AppError('INVALID_INPUT', '图片附件格式不正确')
      }
    }
    return deps.orchestrator.send(req)
  })

  handle(IPC.chatStop, async (p) => {
    const req = z.object({ sessionId: z.string() }).parse(p)
    await deps.orchestrator.stop(req.sessionId)
  })

  handle(IPC.chatClear, async (p) => {
    const req = z.object({ sessionId: z.string() }).parse(p)
    if (deps.orchestrator.isRunning(req.sessionId)) await deps.orchestrator.stop(req.sessionId)
    return deps.sessions.clearMessages(req.sessionId)
  })
  handle(IPC.chatRegenerate, (p) => {
    const req = z.object({ sessionId: z.string(), messageId: z.string() }).parse(p)
    return deps.orchestrator.regenerate(req.sessionId, req.messageId)
  })

  handle(IPC.agentHealthCheck, async (p) => {
    const req = z.object({ agentKey: agentKeySchema.optional() }).parse(p ?? {})
    const list = await deps.registry.healthCheck(req.agentKey ? [req.agentKey] : undefined)
    adoptDetectedPaths(deps.settings, deps.registry)
    return list
  })

  handle(IPC.agentInstall, async (p) => {
    const req = z.object({ agentKey: agentKeySchema }).parse(p)
    const res = await deps.installer.install(req.agentKey)
    return { ...res, settings: redactSettingsSecrets(res.settings) }
  })

  handle(IPC.agentProbe, (p) => {
    const req = z.object({ agentKey: agentKeySchema, prompt: z.string().max(2000).optional(), timeoutMs: z.number().int().min(1000).max(60000).optional() }).parse(p)
    return deps.probe.probe(req.agentKey, req.prompt, req.timeoutMs)
  })

  handle(IPC.notifyList, () => deps.notifications.list())

  handle(IPC.notifyMarkRead, (p) => {
    const req = z.object({ id: z.string().optional(), all: z.boolean().optional() }).parse(p ?? {})
    const unread = deps.notifications.markRead(req.all ? undefined : req.id)
    return { unread }
  })

  handle(IPC.settingsGet, () => redactSettingsSecrets(deps.settings.get()))

  handle(IPC.settingsSet, async (p) => {
    const patch = z
      .object({
        defaultModelBehavior: z.enum(['perSession', 'global']).optional(),
        notifyOnComplete: z.boolean().optional(),
        logRetentionDays: z.number().int().min(1).max(30).optional(),
        customAgentPaths: z.record(z.string(), z.string().max(1000)).optional(),
        demoMode: z.boolean().optional(),
        cloud: z.object({ enabled: z.boolean(), baseUrl: z.string(), autoSync: z.boolean().optional() }).optional(),
        theme: z.enum(['system', 'light', 'dark']).optional(),
        newSessionModel: z.string().max(120).optional(),
        notifyPanelWidth: z.number().min(200).max(420).optional(),
        notifyPanelHeight: z.number().min(120).max(420).optional(),
        bgMode: z.enum(['default', 'color', 'image']).optional(),
        bgColor: z.string().regex(/^#[0-9a-fA-F]{6}$/).optional(),
        bgImage: z.string().max(6_000_000).optional(),
        agentInstallDir: z
          .string()
          .max(500)
          .refine((v) => !/[\u0000-\u001f\u007f]/.test(v) && (v.trim() === '' || path.isAbsolute(v.trim())), '安装目录必须是绝对路径且不含非法字符')
          .optional(),
        updateFeedUrl: z.string().max(500).optional(),
        autoCheckUpdate: z.boolean().optional(),
        uiScale: z.number().min(0.8).max(1.3).optional(),
        engineDefaultModels: z.record(z.string(), z.string().max(120)).optional(),
        engineModelInherit: z.record(z.string(), z.boolean()).optional(),
        engineFallbackModels: z.record(z.string(), z.string().max(120)).optional(),
        preferredNewSessionEngine: z.string().max(60).optional(),
        independentContextDefault: z.boolean().optional(),
        shortcutNewSession: z.string().max(60).optional(),
        shortcutSearch: z.string().max(60).optional(),
        shortcutToggleTheme: z.string().max(60).optional(),
        shortcutOpenSettings: z.string().max(60).optional(),
        customModels: customModelsPatchSchema.optional()
      })
      .partial()
      .parse(p ?? {})
    const prev = deps.settings.get()
    const {
      cloud: cloudPatch,
      customModels: customModelsPatch,
      customAgentPaths: customAgentPathsPatch,
      engineDefaultModels: engineDefaultModelsPatch,
      engineModelInherit: engineModelInheritPatch,
      engineFallbackModels: engineFallbackModelsPatch,
      preferredNewSessionEngine: preferredEnginePatch,
      ...restPatch
    } = patch
    const normalized: Partial<Settings> = { ...restPatch }
    if (customAgentPathsPatch) {
      const nextPaths = pickAgentRecord(customAgentPathsPatch)
      for (const key of AGENT_KEYS) {
        const target = nextPaths[key]
        if (typeof target === 'string' && target.trim() && target !== prev.customAgentPaths?.[key] && !pickGrants.canRead(target)) {
          throw new AppError('INVALID_INPUT', '自定义引擎路径必须通过系统文件选择器选择')
        }
      }
      normalized.customAgentPaths = nextPaths
    }
    if (engineDefaultModelsPatch) normalized.engineDefaultModels = pickAgentRecord(engineDefaultModelsPatch)
    if (engineModelInheritPatch) normalized.engineModelInherit = pickAgentRecord(engineModelInheritPatch)
    if (engineFallbackModelsPatch) normalized.engineFallbackModels = pickAgentRecord(engineFallbackModelsPatch)
    if (preferredEnginePatch && activeAgentKeys.has(preferredEnginePatch)) {
      normalized.preferredNewSessionEngine = preferredEnginePatch as AgentKey
    }
    if (customModelsPatch) {
      const prevModelsById = new Map(prev.customModels.map((m) => [m.id, m]))
      normalized.customModels = customModelsPatch.map((c) => {
        const id = c.id || `cm_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 6)}`
        const incomingKey = typeof c.apiKey === 'string' ? c.apiKey.trim() : ''
        // 渲染层不再回显明文 Key：留空表示沿用主进程已保存的密钥（无法解密时保留原密文）
        const existing = prevModelsById.get(id)
        return {
          id,
          name: c.name,
          modelId: c.modelId,
          baseUrl: c.baseUrl,
          apiKey: incomingKey || existing?.apiKey || '',
          agentKeys: (c.agentKeys || []).filter((k): k is AgentKey => activeAgentKeys.has(k)),
          createdAt: c.createdAt || Date.now(),
          enabled: c.enabled !== false,
          inputPricePerM: c.inputPricePerM ?? 0,
          outputPricePerM: c.outputPricePerM ?? 0,
          protocol: c.protocol || 'openai'
        }
      })
    }
    if (cloudPatch) {
      normalized.cloud = { enabled: cloudPatch.enabled, baseUrl: cloudPatch.baseUrl, autoSync: cloudPatch.autoSync ?? prev.cloud.autoSync }
    }
    const next = deps.settings.update(normalized)
    if (prev.uiScale !== next.uiScale) deps.onSettingsChanged?.(next, prev)
    if (cloudPatch && prev.cloud.baseUrl !== next.cloud.baseUrl) {
      // 切换云端地址必须同时注销旧地址的登录态并关闭旧订阅，防止把旧 token 发往新地址。
      deps.cloud.onBaseUrlChanged(next.cloud.baseUrl)
    }
    if (prev.demoMode !== next.demoMode || JSON.stringify(prev.customAgentPaths) !== JSON.stringify(next.customAgentPaths)) {
      await deps.registry.reconfigure({ demoMode: next.demoMode, customPaths: next.customAgentPaths })
    }
    return redactSettingsSecrets(next)
  })

  handle(IPC.appCleanupLogs, () => deps.diagnostics.cleanupLogs())

  handle(IPC.appExportDiagnostics, () => deps.diagnostics.exportPackage())

  handle(IPC.appUpdateCheck, (p) => {
    const req = z.object({ feedUrl: z.string().max(500).optional() }).parse(p ?? {})
    return deps.update.check(req.feedUrl)
  })

  handle(IPC.appUpdateDownload, () => deps.update.download())

  handle(IPC.customModelTest, (p) => {
    const req = z
      .object({
        id: z.string().max(64).optional(),
        name: z.string().max(60).optional(),
        protocol: z.enum(['openai', 'anthropic', 'gemini', 'ollama']).optional(),
        modelId: z.string().min(1).max(120),
        baseUrl: z.string().min(4).max(300),
        apiKey: z.string().max(300).optional(),
        apiKeyState: z.enum(['ok', 'missing', 'undecryptable']).optional()
      })
      .parse(p)
    // 渲染层不回显明文 Key：未显式传入新 Key 时，按 id 使用主进程中已保存的密钥完成连通性测试
    let apiKey = req.apiKey
    if (!String(apiKey || '').trim() && req.id) {
      const stored = deps.settings.get().customModels.find((c) => c.id === req.id)
      if (stored) apiKey = stored.apiKey
    }
    const { id: _id, ...rest } = req
    return testCustomModelConnection({ ...rest, apiKey })
  })

handle(IPC.statsOverview, (p) => {
const req = z.object({ days: z.number().int().min(7).max(30).optional() }).parse(p ?? {})
const owner = deps.getCurrentUser?.()?.username || ''
return stats.overview(Date.now(), req.days ?? 7, { owner })
})

  handle(IPC.exportMarkdown, (p) => {
    const req = z.object({ sessionId: z.string() }).parse(p)
    return deps.exporter.exportMarkdown(req.sessionId)
  })


  // ---------------- 本地知识库 ----------------
  handle(IPC.kbList, () => deps.knowledge.list())
  handle(IPC.kbAdd, (p) => {
    const req = z
      .object({
        title: z.string().max(80).optional(),
        content: z.string().min(1).max(2 * 1024 * 1024),
        filename: z.string().max(200).optional(),
        tags: z.array(z.string().max(20)).max(10).optional()
      })
      .parse(p)
    return deps.knowledge.addText(req.title || '', req.content, req.filename || '', req.tags || [])
  })
  handle(IPC.kbPreviewDir, (p) => {
    const req = z.object({ path: z.string().min(1) }).parse(p)
    if (!pickGrants.canRead(req.path)) throw new AppError('INVALID_INPUT', '请先通过系统文件夹选择器选择要导入的目录')
    return deps.knowledge.previewDirectory(req.path)
  })
  handle(IPC.kbImportDir, (p) => {
    const req = z.object({ path: z.string().min(1) }).parse(p)
    if (!pickGrants.canRead(req.path)) throw new AppError('INVALID_INPUT', '请先通过系统文件夹选择器选择要导入的目录')
    return deps.knowledge.importDirectory(req.path)
  })
  handle(IPC.kbExportAll, (p) => {
    const req = z.object({ path: z.string().min(1) }).parse(p)
    // add by ydlixd 2026-12-23: 安全修复（知识库导出目录未校验 pick-grants），只允许写入选择器授权的目录
    if (!pickGrants.canRead(req.path)) throw new AppError('INVALID_INPUT', '请先通过系统文件夹选择器选择要导出的目录')
    return deps.knowledge.exportAll(req.path)
  })
  handle(IPC.kbExportMerged, (p) => {
    const req = z.object({ path: z.string().min(1) }).parse(p)
    if (!pickGrants.canRead(req.path)) throw new AppError('INVALID_INPUT', '请先通过系统文件夹选择器选择要导出的目录')
    return deps.knowledge.exportMerged(req.path)
  })
  handle(IPC.kbUpdate, (p) => {
    const req = z
      .object({
        id: z.string().min(1),
        title: z.string().max(80).optional(),
        content: z.string().min(1).max(2 * 1024 * 1024).optional(),
        tags: z.array(z.string().max(20)).max(10).optional()
      })
      .parse(p)
    return deps.knowledge.update(req.id, { title: req.title, content: req.content, tags: req.tags })
  })
  handle(IPC.kbImport, (p) => {
    const req = z.object({ path: z.string().min(1) }).parse(p)
    if (!pickGrants.canRead(req.path)) throw new AppError('INVALID_INPUT', '请先通过系统文件选择器选择要导入的文件')
    return deps.knowledge.importFile(req.path)
  })
  handle(IPC.kbDelete, (p) => {
    const req = z.object({ id: z.string().min(1) }).parse(p)
    deps.knowledge.delete(req.id)
    return { ok: true }
  })
  handle(IPC.kbGet, (p) => {
    const req = z.object({ id: z.string().min(1) }).parse(p)
    return deps.knowledge.get(req.id)
  })
  handle(IPC.kbSearch, (p) => {
    const req = z.object({ query: z.string().max(200), limit: z.number().int().min(1).max(50).optional() }).parse(p)
    return deps.knowledge.search(req.query, req.limit ?? 10)
  })

  // ---------------- 工作流编排 ----------------
  handle(IPC.botList, () => deps.bot.list())
  handle(IPC.botGetWorkDir, () => deps.bot.getWorkDir())
  handle(IPC.botGetConfig, () => deps.bot.getConfig())
  handle(IPC.botSetModel, (p) => deps.bot.setModel(z.object({ model: z.string().max(300) }).parse(p).model))
  handle(IPC.botSetMode, (p) =>
    deps.bot.setMode(z.object({ mode: z.enum(['read-only', 'workspace-write', 'danger-full-access']) }).parse(p).mode)
  )
  handle(IPC.botSetWorkDir, (p) => {
    const req = z.object({ workDir: z.string().trim().min(1).max(1000) }).parse(p)
    return deps.bot.setWorkDir(req.workDir)
  })
  handle(IPC.botGroupsList, () => deps.bot.listGroups())
  handle(IPC.botGroupCreate, (p) => deps.bot.createGroup(z.object({ name: z.string().trim().min(1).max(40) }).parse(p).name))
  handle(IPC.botGroupRename, (p) => {
    const req = z.object({ id: z.string().min(1), name: z.string().trim().min(1).max(40) }).parse(p)
    return deps.bot.renameGroup(req.id, req.name)
  })
  handle(IPC.botGroupDelete, (p) => deps.bot.deleteGroup(z.object({ id: z.string().min(1) }).parse(p).id))
  handle(IPC.botGroupSetCollapsed, (p) => {
    const req = z.object({ id: z.string().min(1), collapsed: z.boolean() }).parse(p)
    return deps.bot.setGroupCollapsed(req.id, req.collapsed)
  })
  handle(IPC.botTaskMove, (p) => {
    const req = z.object({ taskId: z.string().min(1), groupId: z.string().min(1).nullable().optional() }).parse(p)
    return deps.bot.moveTaskToGroup(req.taskId, req.groupId || null)
  })
  handle(IPC.botTaskDelete, (p) => deps.bot.deleteTask(z.object({ taskId: z.string().min(1) }).parse(p).taskId))
  handle(IPC.botSend, (p) => {
    const req = z
      .object({
        instruction: z.string().trim().min(1).max(20000),
        workDir: z.string().max(1000).optional(),
        attachments: z
          .array(
            z.object({
              name: z.string().max(255),
              path: z.string().max(4096).optional(),
              size: z.number().nonnegative().max(1024 * 1024 * 1024).optional(),
              kind: z.enum(['image', 'file']).optional(),
              mime: z.string().max(120).optional(),
              dataUrl: z.string().max(MAX_GROUP_IMAGE_DATA_URL_CHARS).optional()
            })
          )
          .max(MAX_GROUP_ATTACHMENTS)
          .optional()
      })
      .parse(p)
    for (const a of req.attachments || []) {
      if (a.path && !pickGrants.canRead(a.path)) throw new AppError('INVALID_INPUT', '图片必须通过系统文件选择器选择')
      if (a.dataUrl && !isAllowedGroupImageDataUrl(a.dataUrl)) throw new AppError('INVALID_INPUT', '图片附件格式不正确')
    }
    return deps.bot.send(req.instruction, req.workDir, req.attachments)
  })
  handle(IPC.botStop, () => deps.bot.stop())

  handle(IPC.workflowList, () => deps.workflow.list())
  handle(IPC.workflowSave, (p) => {
    const stepSchema = z.object({
      id: z.string().optional(),
      name: z.string().min(1).max(64),
      agentKey: agentKeySchema,
      promptTemplate: z.string().max(8000),
      model: z.string().optional(),
      // 新三档权限模式 + 旧模板 / 草稿中的模式别名，保存时由工作流服务归一。
      mode: z.enum(['read-only', 'workspace-write', 'danger-full-access', 'default', 'code', 'auto', 'readonly']).optional(),
      workDir: z.string().max(500).optional(),
      parallelGroup: z.string().max(60).optional(),
      timeoutSec: z.number().int().min(5).max(3600).optional(),
      kind: z.enum(['agent', 'approval', 'release']).optional(),
      release: z
        .object({
          scope: z.enum(['full', 'incremental', 'both']).optional(),
          version: z.string().max(40).optional(),
          notes: z.string().max(12000).optional(),
          repoDir: z.string().max(1000).optional()
        })
        .optional(),
      condition: z.string().max(300).optional(),
      fileScope: z.array(z.string().max(260)).max(50).optional(),
      loopCount: z.number().int().min(1).max(10).optional(),
      loopUntil: z.string().max(300).optional(),
      retryCount: z.number().int().min(0).max(5).optional(),
      onError: z.enum(['abort', 'continue']).optional(),
      dependsOn: z.array(z.string().max(80)).max(20).optional()
    })
    const supervisorSchema = z.object({
      agentKey: agentKeySchema,
      model: z.string().max(160).optional(),
      reviewerAgentKey: agentKeySchema,
      reviewerModel: z.string().max(160).optional(),
      aggregatorAgentKey: agentKeySchema,
      aggregatorModel: z.string().max(160).optional(),
      maxNodes: z.number().int().min(1).max(10).optional(),
      timeoutSec: z.number().int().min(5).max(3600).optional()
    })
    const req = z
      .object({
        id: z.string().optional(),
        name: z.string().min(1).max(64),
        description: z.string().max(200).optional(),
        mode: z.enum(['steps', 'supervisor']).optional(),
        supervisor: supervisorSchema.optional(),
        variables: z.record(z.string().max(60), z.string().max(8000)).optional(),
        workDir: z.string().max(500).optional(),
        isolation: z.enum(['none', 'worktree', 'copy']).optional(),
        mergeReview: z.boolean().optional(),
        schedule: z
          .object({
            enabled: z.boolean(),
            mode: z.enum(['interval', 'daily']),
            intervalMinutes: z.number().int().min(1).max(1440).optional(),
            dailyTime: z.string().max(10).optional(),
            input: z.string().max(4000).optional()
          })
          .optional(),
        steps: z.array(stepSchema).max(10)
      })
      .parse(p)
    const input: WorkflowInput = {
      id: req.id,
      name: req.name,
      description: req.description,
      mode: req.mode,
      supervisor: req.supervisor,
      variables: req.variables,
      workDir: req.workDir,
      isolation: req.isolation,
      mergeReview: req.mergeReview,
      schedule: req.schedule,
      steps: req.steps.map((s) => ({
        id: s.id || '',
        name: s.name,
        agentKey: s.agentKey,
        promptTemplate: s.promptTemplate,
        model: s.model,
        mode: s.mode,
        workDir: s.workDir,
        parallelGroup: s.parallelGroup,
        timeoutSec: s.timeoutSec,
        kind: s.kind,
        release: s.release,
        condition: s.condition,
        fileScope: s.fileScope,
        loopCount: s.loopCount,
        loopUntil: s.loopUntil,
        retryCount: s.retryCount,
        onError: s.onError,
        dependsOn: s.dependsOn
      })) as WorkflowInput['steps']
    }
    return deps.workflow.save(input)
  })
  handle(IPC.workflowDelete, (p) => {
    const req = z.object({ id: z.string().min(1) }).parse(p)
    deps.workflow.delete(req.id)
    return { ok: true }
  })
  handle(IPC.workflowRun, (p) => {
    const req = z.object({ workflowId: z.string().min(1), input: z.string().max(4000).optional() }).parse(p)
    return deps.workflow.run(req.workflowId, req.input || '')
  })
  handle(IPC.workflowRuns, () => deps.workflow.runs())
  handle(IPC.workflowCancel, (p) => {
    const req = z.object({ runId: z.string().min(1) }).parse(p)
    return deps.workflow.cancel(req.runId)
  })
  handle(IPC.workflowApprove, (p) => {
    const req = z
      .object({ runId: z.string().min(1), stepIndex: z.number().int().min(0), approved: z.boolean(), comment: z.string().max(2000).optional() })
      .parse(p)
    return deps.workflow.approve(req.runId, req.stepIndex, req.approved, req.comment)
  })
  handle(IPC.workflowRollback, (p) => {
    const req = z.object({ runId: z.string().min(1) }).parse(p)
    return deps.workflow.rollbackRun(req.runId)
  })
  handle(IPC.workflowExportReport, async (p) => {
    const req = z.object({ runId: z.string().min(1), format: z.enum(['md', 'doc', 'pdf', 'docx', 'xlsx']) }).parse(p)
    const win = deps.getWindow()
    const fs = await import('node:fs')
    if (req.format === 'docx' || req.format === 'xlsx') {
      const isWord = req.format === 'docx'
      const res = deps.workflow.buildRunOfficeReport(req.runId, req.format)
      const opts = {
        defaultPath: res.filename,
        filters: [{ name: isWord ? 'Word 文档' : 'Excel 工作簿', extensions: [isWord ? 'docx' : 'xlsx'] }]
      }
      const saved = win ? await dialog.showSaveDialog(win, opts) : await dialog.showSaveDialog(opts)
      if (saved.canceled || !saved.filePath) return { canceled: true }
      fs.writeFileSync(saved.filePath, res.content)
      return { canceled: false, path: saved.filePath }
    }
    const res = deps.workflow.exportReport(req.runId, req.format)
    const filters =
      req.format === 'md'
        ? [{ name: 'Markdown', extensions: ['md'] }]
        : req.format === 'doc'
          ? [{ name: 'Word 文档', extensions: ['doc'] }]
          : [{ name: 'PDF 文档', extensions: ['pdf'] }]
    const opts = { defaultPath: res.filename, filters }
    const saved = win ? await dialog.showSaveDialog(win, opts) : await dialog.showSaveDialog(opts)
    if (saved.canceled || !saved.filePath) return { canceled: true }
    if (req.format === 'pdf') {
      const bw = new BrowserWindow({ show: false, width: 900, height: 1200, webPreferences: { sandbox: true } })
      try {
        await bw.loadURL('data:text/html;charset=utf-8,' + encodeURIComponent(reportHtmlForPdf(res)))
        const pdf = await bw.webContents.printToPDF({ printBackground: true, pageSize: 'A4' })
        fs.writeFileSync(saved.filePath, pdf)
      } finally {
        bw.destroy()
      }
    } else {
      fs.writeFileSync(saved.filePath, (req.format === 'doc' ? '\ufeff' : '') + res.content, 'utf8')
    }
    return { canceled: false, path: saved.filePath }
  })
  handle(IPC.workflowExportStep, async (p) => {
    const req = z
      .object({ runId: z.string().min(1), stepIndex: z.number().int().min(0), format: z.enum(['docx', 'xlsx', 'md', 'doc', 'pdf']).default('docx') })
      .parse(p)
    const win = deps.getWindow()
    const fs = await import('node:fs')
    if (req.format === 'docx' || req.format === 'xlsx') {
      const isWord = req.format === 'docx'
      const ext = isWord ? 'docx' : 'xlsx'
      const label = isWord ? 'Word' : 'Excel'
      const docs = isWord
        ? deps.workflow.buildStepDocxDocuments(req.runId, req.stepIndex)
        : deps.workflow.buildStepXlsxDocuments(req.runId, req.stepIndex)
      if (docs.length > 1) {
        const opts = { title: `选择 ${label} 文档保存目录（将分别生成多个文档）`, properties: ['openDirectory' as const, 'createDirectory' as const] }
        const dirRes = win ? await dialog.showOpenDialog(win, opts) : await dialog.showOpenDialog(opts)
        if (dirRes.canceled || !dirRes.filePaths[0]) return { canceled: true }
        const dir = dirRes.filePaths[0]
        const paths: string[] = []
        for (const d of docs) {
          let target = path.join(dir, d.filename)
          if (fs.existsSync(target)) {
            const stem = d.filename.replace(new RegExp(`\\.${ext}$`, 'i'), '')
            let n = 2
            while (fs.existsSync(path.join(dir, `${stem}-${n}.${ext}`))) n++
            target = path.join(dir, `${stem}-${n}.${ext}`)
          }
          fs.writeFileSync(target, d.content)
          paths.push(target)
        }
        return { canceled: false, path: dir, paths }
      }
      const doc = docs[0]
      const opts = { defaultPath: doc.filename, filters: [{ name: isWord ? 'Word 文档' : 'Excel 工作簿', extensions: [ext] }] }
      const saved = win ? await dialog.showSaveDialog(win, opts) : await dialog.showSaveDialog(opts)
      if (saved.canceled || !saved.filePath) return { canceled: true }
      fs.writeFileSync(saved.filePath, doc.content)
      return { canceled: false, path: saved.filePath, paths: [saved.filePath] }
    }
    const res = deps.workflow.exportStep(req.runId, req.stepIndex, req.format)
    const filters =
      req.format === 'md'
        ? [{ name: 'Markdown 文档', extensions: ['md'] }]
        : req.format === 'doc'
          ? [{ name: 'Word 文档', extensions: ['doc'] }]
          : [{ name: 'PDF 文档', extensions: ['pdf'] }]
    const opts = { defaultPath: res.filename, filters }
    const saved = win ? await dialog.showSaveDialog(win, opts) : await dialog.showSaveDialog(opts)
    if (saved.canceled || !saved.filePath) return { canceled: true }
    if (req.format === 'pdf') {
      const bw = new BrowserWindow({ show: false, width: 900, height: 1200, webPreferences: { sandbox: true } })
      try {
        await bw.loadURL('data:text/html;charset=utf-8,' + encodeURIComponent(reportHtmlForPdf(res)))
        const pdf = await bw.webContents.printToPDF({ printBackground: true, pageSize: 'A4' })
        fs.writeFileSync(saved.filePath, pdf)
      } finally {
        bw.destroy()
      }
    } else {
      fs.writeFileSync(saved.filePath, (req.format === 'doc' ? '\ufeff' : '') + res.content, 'utf8')
    }
    return { canceled: false, path: saved.filePath }
  })
  handle(IPC.workflowExportDocs, async (p) => {
    const req = z.object({ runId: z.string().min(1), format: z.enum(['docx', 'xlsx']).default('docx') }).parse(p)
    const run = deps.workflow.getRun(req.runId)
    if (!run) throw new AppError('INVALID_INPUT', '运行记录不存在')
    const fs = await import('node:fs')
    const ext = req.format
    const label = ext === 'docx' ? 'Word' : 'Excel'
    const docs = (run.artifacts || []).filter((a) => a.name.toLowerCase().endsWith(`.${ext}`) && fs.existsSync(a.path))
    if (docs.length === 0) throw new AppError('INVALID_INPUT', `该运行暂无可下载的 ${label} 文档附件`)
    const win = deps.getWindow()
    const opts = { title: `选择 ${label} 文档保存目录（每个文档单独生成）`, properties: ['openDirectory' as const, 'createDirectory' as const] }
    const dirRes = win ? await dialog.showOpenDialog(win, opts) : await dialog.showOpenDialog(opts)
    if (dirRes.canceled || !dirRes.filePaths[0]) return { canceled: true }
    const dir = dirRes.filePaths[0]
    const paths: string[] = []
    for (const doc of docs) {
      let target = path.join(dir, doc.name)
      if (fs.existsSync(target)) {
        const stem = doc.name.replace(new RegExp(`\\.${ext}$`, 'i'), '')
        let n = 2
        while (fs.existsSync(path.join(dir, `${stem}-${n}.${ext}`))) n++
        target = path.join(dir, `${stem}-${n}.${ext}`)
      }
      fs.copyFileSync(doc.path, target)
      paths.push(target)
    }
    return { canceled: false, dir, files: paths.map((x) => path.basename(x)), paths }
  })
  handle(IPC.workflowDownloadArtifact, async (p) => {
    const req = z.object({ runId: z.string().min(1), artifactId: z.string().min(1) }).parse(p)
    const art = deps.workflow.getArtifact(req.runId, req.artifactId)
    if (!art) throw new AppError('INVALID_INPUT', '产物不存在')
    const fs = await import('node:fs')
    if (!fs.existsSync(art.path)) throw new AppError('INVALID_INPUT', '产物文件不存在或已被删除')
    const win = deps.getWindow()
    const ext = /\.([a-z0-9]+)$/i.exec(art.name)?.[1]?.toLowerCase()
    const filters = ext ? [{ name: `${ext.toUpperCase()} 文件`, extensions: [ext] }] : []
    const opts = { defaultPath: art.name, filters }
    const saved = win ? await dialog.showSaveDialog(win, opts) : await dialog.showSaveDialog(opts)
    if (saved.canceled || !saved.filePath) return { canceled: true }
    fs.copyFileSync(art.path, saved.filePath)
    return { canceled: false, path: saved.filePath }
  })
  handle(IPC.workflowExportTemplate, async (p) => {
    const req = z.object({ id: z.string().min(1) }).parse(p)
    const res = deps.workflow.exportTemplate(req.id)
    const win = deps.getWindow()
    const opts = { defaultPath: res.filename, filters: [{ name: '工作流模板 JSON', extensions: ['json'] }] }
    const saved = win ? await dialog.showSaveDialog(win, opts) : await dialog.showSaveDialog(opts)
    if (saved.canceled || !saved.filePath) return { canceled: true }
    const fs = await import('node:fs')
    fs.writeFileSync(saved.filePath, res.content, 'utf8')
    return { canceled: false, path: saved.filePath }
  })
  handle(IPC.workflowImportTemplate, async () => {
    const win = deps.getWindow()
    const opts = { properties: ['openFile' as const], filters: [{ name: '工作流模板 JSON', extensions: ['json'] }] }
    const res = win ? await dialog.showOpenDialog(win, opts) : await dialog.showOpenDialog(opts)
    if (res.canceled || !res.filePaths[0]) return null
    const fs = await import('node:fs')
    const raw = fs.readFileSync(res.filePaths[0], 'utf8')
    return deps.workflow.importTemplate(raw)
  })

  // ---------------- 发布版本（仅本地构建注册，正式构建整段被构建期常量剔除） ----------------
  if (__DAWNSTACK_LOCAL_RELEASE__ && deps.release) {
    const release = deps.release
    handle(IPC.releaseHistory, (p) => {
      const req = z.object({ force: z.boolean().optional() }).optional().parse(p)
      return release.history(!!req?.force)
    })
    handle(IPC.releaseInspect, (p) => {
      const req = z
        .object({ repoDir: z.string().max(1000).optional(), version: z.string().max(40).optional() })
        .optional()
        .parse(p)
      return release.inspect(req?.repoDir, req?.version)
    })
    handle(IPC.releaseStart, (p) => {
      const req = z
        .object({
          repoDir: z.string().max(1000).optional(),
          version: z.string().max(40).optional(),
          scope: z.enum(['full', 'incremental', 'both']).optional(),
          notes: z.string().max(12000).optional(),
          source: z.enum(['page', 'workflow']).optional(),
          products: z.array(z.string().max(64)).max(20).optional(),
          platforms: z.array(z.string().max(32)).max(2).optional(),
          stopOnError: z.boolean().optional(),
          // 多工程源码目录：缺省（不传/空数组）时按既有 repoDir 单目录路径执行，行为与现状等价。
          repoDirs: z.array(z.string().max(1000)).max(20).optional(),
          productRepos: z
            .array(z.object({ productId: z.string().max(64).optional(), repoDir: z.string().max(1000) }))
            .max(20)
            .optional()
        })
        .parse(p ?? {})
      // 契约要求 schema 侧保持 z.string()（逐字一致），平台合法性由服务层用 normalizePlatformList 校验
      return release.start({ ...req, platforms: req.platforms as ReleasePlatform[] | undefined })
    })
    handle(IPC.releaseCancel, (p) => {
      const req = z.object({ id: z.string().min(1) }).parse(p)
      return release.cancel(req.id)
    })
    handle(IPC.releasePause, (p) => {
      const req = z.object({ id: z.string().min(1) }).parse(p)
      return release.pause(req.id)
    })
    handle(IPC.releaseResume, (p) => {
      const req = z.object({ id: z.string().min(1) }).parse(p)
      return release.resume(req.id)
    })
  }

  // ---------------- 引擎群聊 ----------------
  {
    const groupChat = deps.groupChat
    const agentKeySchemaForGroup = z.enum(AGENT_KEYS as [AgentKey, ...AgentKey[]])
    handle(IPC.groupPickAttachments, async (p) => {
      const req = z.object({ kind: z.enum(['file', 'image']).optional() }).parse(p ?? {})
      const imagesOnly = req.kind === 'image'
      const options: Electron.OpenDialogOptions = {
        title: imagesOnly ? '发送图片' : '发送附件',
        properties: ['openFile', 'multiSelections'],
        ...(imagesOnly ? { filters: [{ name: '图片', extensions: GROUP_IMAGE_EXTENSIONS }] } : {})
      }
      // 冒烟场景使用预置样本文件，避免弹出系统文件选择框阻塞自动化。
      const smokeInjected = process.env.QS_SMOKE_DIR
        ? imagesOnly
          ? process.env.QS_SMOKE_GROUP_IMAGES
          : process.env.QS_SMOKE_GROUP_FILES
        : ''
      let filePaths: string[] | null = smokeInjected
        ? smokeInjected.split(path.delimiter).map((x) => x.trim()).filter(Boolean)
        : null
      if (!filePaths) {
        const win = deps.getWindow()
        const res = win ? await dialog.showOpenDialog(win, options) : await dialog.showOpenDialog(options)
        if (res.canceled || res.filePaths.length === 0) return []
        filePaths = res.filePaths
      }
      if (filePaths.length === 0) return []
      pickGrants.grantFiles(filePaths)
      if (filePaths.length > MAX_GROUP_ATTACHMENTS) {
        throw new AppError('INVALID_INPUT', `一次最多选择 ${MAX_GROUP_ATTACHMENTS} 个附件`)
      }
      const fs = await import('node:fs')
      const picked: GroupChatAttachment[] = []
      for (const file of filePaths) {
        const name = path.basename(file) || file
        let size = 0
        try {
          size = fs.statSync(file).size
        } catch {
          throw new AppError('INVALID_INPUT', `无法读取「${name}」，文件可能已被移动`)
        }
        const imageMime = groupImageMime(name)
        if (!imageMime) {
          if (size > MAX_GROUP_FILE_BYTES) {
            throw new AppError('INVALID_INPUT', `附件「${name}」超过 ${MAX_GROUP_FILE_BYTES / 1024 / 1024}MB，请改用网盘链接`)
          }
          picked.push({ id: randomUUID(), name, size, mime: 'application/octet-stream', kind: 'file' as const, path: file })
          continue
        }
        if (size > MAX_GROUP_IMAGE_BYTES) {
          throw new AppError('INVALID_INPUT', `图片「${name}」超过 ${MAX_GROUP_IMAGE_BYTES / 1024 / 1024}MB，请压缩后再发送`)
        }
        const dataUrl = `data:${imageMime};base64,${fs.readFileSync(file).toString('base64')}`
        picked.push({ id: randomUUID(), name, size, mime: imageMime, kind: 'image' as const, path: file, dataUrl })
      }
      return picked
    })
    handle(IPC.groupList, () => groupChat.list())
    handle(IPC.groupGet, (p) => groupChat.get(z.object({ id: z.string().min(1) }).parse(p).id))
    handle(IPC.groupCreate, (p) => {
      const req = z
        .object({
          name: z.string().min(1).max(60),
          topic: z.string().max(200).optional(),
          members: z
            .array(z.object({ agentKey: agentKeySchemaForGroup, role: z.string().max(20).optional() }))
            .max(MAX_GROUP_MEMBERS)
            .optional()
        })
        .parse(p)
      return groupChat.create(req)
    })
    handle(IPC.groupDelete, (p) => {
      groupChat.delete(z.object({ id: z.string().min(1) }).parse(p).id)
      return { ok: true }
    })
    handle(IPC.groupSetFavorite, (p) => {
      const req = z.object({ id: z.string().min(1), favorite: z.boolean() }).parse(p)
      return groupChat.setFavorite(req.id, req.favorite)
    })
    handle(IPC.groupSend, (p) => {
      const req = z
        .object({
          id: z.string().min(1),
          text: z.string().max(20000).default(''),
          attachments: z
            .array(
              z.object({
                id: z.string().max(100).optional(),
                name: z.string().min(1).max(255),
                size: z.number().int().nonnegative().max(1024 * 1024 * 1024).optional(),
                mime: z.string().max(120).optional(),
                kind: z.enum(['image', 'file']).optional(),
                path: z.string().max(4096).optional(),
                dataUrl: z.string().max(MAX_GROUP_IMAGE_DATA_URL_CHARS).optional()
              })
            )
            .max(MAX_GROUP_ATTACHMENTS)
            .optional()
        })
        .refine((v) => v.text.trim().length > 0 || (v.attachments && v.attachments.length > 0), {
          message: '消息内容与附件不能同时为空'
        })
        .parse(p)
      for (const attachment of req.attachments || []) {
        if (attachment.path && !pickGrants.canRead(attachment.path)) {
          throw new AppError('INVALID_INPUT', '群聊附件必须通过系统文件选择器选择')
        }
      }
      return groupChat.send(req.id, req.text, req.attachments || [])
    })
    handle(IPC.groupStop, (p) => groupChat.stop(z.object({ id: z.string().min(1) }).parse(p).id))
    handle(IPC.groupSummary, (p) => groupChat.summary(z.object({ id: z.string().min(1) }).parse(p).id))
    handle(IPC.groupAddMember, (p) => {
      const req = z
        .object({ id: z.string().min(1), agentKey: agentKeySchemaForGroup, role: z.string().max(20).optional() })
        .parse(p)
      return groupChat.addMember(req.id, req.agentKey, req.role)
    })
    handle(IPC.groupRemoveMember, (p) => {
      const req = z.object({ id: z.string().min(1), agentKey: agentKeySchemaForGroup }).parse(p)
      return groupChat.removeMember(req.id, req.agentKey)
    })
    handle(IPC.groupSetMode, (p) => {
      const req = z.object({ id: z.string().min(1), mode: z.enum(['roundtable', 'sequential']) }).parse(p)
      return groupChat.setMode(req.id, req.mode)
    })
  }

  // ---------------- 云端协作服务 ----------------
  handle(IPC.cloudStatus, () => deps.cloud.status())
  handle(IPC.cloudLogin, (p) => {
    const req = z.object({ baseUrl: z.string().min(1), username: z.string().min(1), password: z.string().min(1) }).parse(p)
    return deps.cloud.login(req.baseUrl, req.username, req.password)
  })
  handle(IPC.cloudRegister, (p) => {
    const req = z
      .object({ baseUrl: z.string().min(1), username: z.string().min(3), password: z.string().min(6), displayName: z.string().optional() })
      .parse(p)
    return deps.cloud.register(req.baseUrl, req.username, req.password, req.displayName)
  })
  handle(IPC.cloudLogout, () => deps.cloud.logout())
  handle(IPC.cloudTeams, () => deps.cloud.teams())
  handle(IPC.cloudCreateTeam, (p) => {
    const req = z.object({ name: z.string().min(1).max(128) }).parse(p)
    return deps.cloud.createTeam(req.name)
  })
  handle(IPC.cloudMembers, (p) => {
    const req = z.object({ teamId: z.number().int() }).parse(p)
    return deps.cloud.members(req.teamId)
  })
  handle(IPC.cloudAddMember, (p) => {
    const req = z.object({ teamId: z.number().int(), username: z.string().min(1), role: z.string().optional() }).parse(p)
    return deps.cloud.addMember(req.teamId, req.username, req.role)
  })
  handle(IPC.cloudAudit, (p) => {
    const req = z.object({ teamId: z.number().int(), limit: z.number().int().min(1).max(200).optional(), action: z.string().optional() }).parse(p)
    return deps.cloud.audit(req.teamId, req.limit ?? 50, req.action || undefined)
  })
  handle(IPC.cloudKbList, (p) => {
    const req = z.object({ teamId: z.number().int() }).parse(p)
    return deps.cloud.teamKbList(req.teamId)
  })
  handle(IPC.cloudKbSave, (p) => {
    const req = z
      .object({
        teamId: z.number().int(),
        id: z.number().int().optional(),
        title: z.string().min(1).max(200),
        content: z.string().min(1).max(2 * 1024 * 1024),
        tags: z.array(z.string().max(20)).max(10).optional(),
        note: z.string().max(200).optional()
      })
      .parse(p)
    return deps.cloud.teamKbSave(req.teamId, { id: req.id, title: req.title, content: req.content, tags: req.tags, note: req.note })
  })
  handle(IPC.cloudKbDelete, (p) => {
    const req = z.object({ teamId: z.number().int(), docId: z.number().int() }).parse(p)
    return deps.cloud.teamKbDelete(req.teamId, req.docId)
  })
  handle(IPC.cloudKbVersions, (p) => {
    const req = z.object({ teamId: z.number().int(), docId: z.number().int() }).parse(p)
    return deps.cloud.teamKbVersions(req.teamId, req.docId)
  })
  handle(IPC.cloudKbVersion, (p) => {
    const req = z.object({ teamId: z.number().int(), docId: z.number().int(), versionId: z.number().int() }).parse(p)
    return deps.cloud.teamKbVersion(req.teamId, req.docId, req.versionId)
  })
  handle(IPC.cloudKbPolicy, (p) => {
    const req = z.object({ teamId: z.number().int(), policy: z.enum(['ALL', 'ADMIN_CREATOR']) }).parse(p)
    return deps.cloud.teamKbPolicy(req.teamId, req.policy)
  })
  handle(IPC.cloudKbRestore, (p) => {
    const req = z.object({ teamId: z.number().int(), docId: z.number().int(), versionId: z.number().int() }).parse(p)
    return deps.cloud.teamKbRestore(req.teamId, req.docId, req.versionId)
  })
  handle(IPC.cloudKbSearch, (p) => {
    const req = z.object({ teamId: z.number().int(), query: z.string().max(200), limit: z.number().int().min(1).max(50).optional() }).parse(p)
    return deps.cloud.teamKbSearch(req.teamId, req.query, req.limit ?? 20)
  })
  handle(IPC.cloudCreateInvite, (p) => {
    const req = z.object({ teamId: z.number().int(), role: z.string().optional() }).parse(p)
    return deps.cloud.createInvite(req.teamId, req.role)
  })
  handle(IPC.cloudAcceptInvite, (p) => {
    const req = z.object({ code: z.string().min(1) }).parse(p)
    return deps.cloud.acceptInvite(req.code)
  })
  handle(IPC.cloudTeamSessions, (p) => {
    const req = z.object({ teamId: z.number().int() }).parse(p)
    return deps.cloud.teamSessions(req.teamId)
  })
  handle(IPC.cloudShareSession, (p) => {
    const req = z.object({ teamId: z.number().int(), sessionId: z.string().min(1) }).parse(p)
    return deps.cloud.shareSession(req.teamId, req.sessionId)
  })
  handle(IPC.cloudTeamSession, (p) => {
    const req = z.object({ teamId: z.number().int(), sharedId: z.number().int() }).parse(p)
    return deps.cloud.teamSession(req.teamId, req.sharedId)
  })
  handle(IPC.cloudCreateShare, (p) => {
    const req = z
      .object({ sharedSessionId: z.number().int(), password: z.string().optional(), expiresInHours: z.number().optional() })
      .parse(p)
    return deps.cloud.createShare(req.sharedSessionId, req.password, req.expiresInHours)
  })
  handle(IPC.cloudRevokeShare, (p) => {
    const req = z.object({ id: z.number().int() }).parse(p)
    return deps.cloud.revokeShare(req.id)
  })
  handle(IPC.cloudComments, (p) => {
    const req = z.object({ sharedId: z.number().int() }).parse(p)
    return deps.cloud.comments(req.sharedId)
  })
  handle(IPC.cloudAddComment, (p) => {
    const req = z.object({ sharedId: z.number().int(), content: z.string().min(1).max(2000), messageId: z.string().optional() }).parse(p)
    return deps.cloud.addComment(req.sharedId, req.content, req.messageId)
  })
  handle(IPC.cloudSyncNow, () => deps.cloud.syncNow())
  handle(IPC.cloudSyncPush, () => deps.cloud.syncPush())
  handle(IPC.cloudSyncPull, () => deps.cloud.syncPull())
  handle(IPC.cloudSubscribeComments, (p) => {
    const req = z.object({ sharedId: z.number().int() }).parse(p)
    return deps.cloud.subscribeComments(req.sharedId)
  })
  handle(IPC.cloudUnsubscribeComments, (p) => {
    const req = z.object({ sharedId: z.number().int() }).parse(p)
    return deps.cloud.unsubscribeComments(req.sharedId)
  })
  handle(IPC.cloudSyncState, () => deps.cloud.syncState())
  handle(IPC.cloudUploadFile, (p) => {
    const req = z.object({ path: z.string().min(1) }).parse(p)
    if (!pickGrants.canRead(req.path)) throw new AppError('INVALID_INPUT', '请先通过系统文件选择器选择要上传的文件')
    return deps.cloud.uploadFile(req.path)
  })

  handle(IPC.dialogPickFiles, async () => {
    const win = deps.getWindow()
    const res = win
      ? await dialog.showOpenDialog(win, { properties: ['openFile', 'multiSelections'] })
      : await dialog.showOpenDialog({ properties: ['openFile', 'multiSelections'] })
    if (res.canceled) return []
    pickGrants.grantFiles(res.filePaths)
    const fs = await import('node:fs')
    return res.filePaths.map((p) => {
      let size = 0
      try {
        size = fs.statSync(p).size
      } catch {
        size = 0
      }
      const name = p.split(/[\\/]/).pop() || p
      const mime = groupImageMime(name)
      if (mime && size > 0 && size <= MAX_GROUP_IMAGE_BYTES) {
        try {
          return { name, path: p, size, kind: 'image', mime, dataUrl: `data:${mime};base64,${fs.readFileSync(p).toString('base64')}` }
        } catch {
          // 读取图片预览失败仍可作为普通文件路径发送
        }
      }
      return { name, path: p, size }
    })
  })

  handle(IPC.dialogPickImages, async () => {
    const win = deps.getWindow()
    const options = {
      title: '选择要发送的图片',
      properties: ['openFile', 'multiSelections'] as ('openFile' | 'multiSelections')[],
      filters: [{ name: '图片', extensions: GROUP_IMAGE_EXTENSIONS }]
    }
    const res = win ? await dialog.showOpenDialog(win, options) : await dialog.showOpenDialog(options)
    if (res.canceled) return []
    if (res.filePaths.length > MAX_GROUP_ATTACHMENTS) {
      throw new AppError('INVALID_INPUT', `一次最多选择 ${MAX_GROUP_ATTACHMENTS} 张图片`)
    }
    pickGrants.grantFiles(res.filePaths)
    const out: AttachmentRef[] = []
    for (const file of res.filePaths) {
      const name = path.basename(file) || file
      const mime = groupImageMime(name)
      if (!mime) throw new AppError('INVALID_INPUT', `不支持的图片格式：${name}（支持 png/jpg/jpeg/webp/gif/bmp）`)
      const size = fs.statSync(file).size
      if (size > MAX_GROUP_IMAGE_BYTES) {
        throw new AppError('INVALID_INPUT', `图片「${name}」超过 ${MAX_GROUP_IMAGE_BYTES / 1024 / 1024}MB，请压缩后再发送`)
      }
      out.push({ name, path: file, size, kind: 'image', mime, dataUrl: `data:${mime};base64,${fs.readFileSync(file).toString('base64')}` })
    }
    return out
  })

  handle(IPC.dialogPickDirectory, async (p) => {
    const req = z.object({ title: z.string().optional(), defaultPath: z.string().optional() }).parse(p ?? {})
    const win = deps.getWindow()
    const options = { title: req.title, defaultPath: req.defaultPath || undefined, properties: ['openDirectory'] as const }
    const res = win
      ? await dialog.showOpenDialog(win, { ...options, properties: ['openDirectory'] })
      : await dialog.showOpenDialog({ ...options, properties: ['openDirectory'] })
    if (res.canceled || !res.filePaths[0]) return null
    pickGrants.grantDirectory(res.filePaths[0])
    return res.filePaths[0]
  })

  handle(IPC.dialogPickDirectories, async (p) => {
    const req = z.object({ title: z.string().optional(), defaultPath: z.string().optional() }).parse(p ?? {})
    const win = deps.getWindow()
    const options = {
      title: req.title || '选择工程源码目录（可多选）',
      defaultPath: req.defaultPath || undefined,
      properties: ['openDirectory', 'multiSelections'] as ('openDirectory' | 'multiSelections')[]
    }
    const res = win ? await dialog.showOpenDialog(win, options) : await dialog.showOpenDialog(options)
    if (res.canceled) return []
    for (const dir of res.filePaths) pickGrants.grantDirectory(dir)
    return res.filePaths
  })

  handle(IPC.dialogPickImage, async () => {
    const win = deps.getWindow()
    const options = {
      title: '选择背景图片',
      properties: ['openFile'] as const,
      filters: [{ name: '图片', extensions: ['png', 'jpg', 'jpeg', 'webp', 'bmp', 'gif'] }]
    }
    const res = win
      ? await dialog.showOpenDialog(win, { ...options, properties: ['openFile'] })
      : await dialog.showOpenDialog({ ...options, properties: ['openFile'] })
    if (res.canceled || !res.filePaths[0]) return null
    const file = res.filePaths[0]
    pickGrants.grantFiles([file])
    const fs = await import('node:fs')
    const stat = fs.statSync(file)
    if (stat.size > 4 * 1024 * 1024) throw new AppError('INVALID_INPUT', '背景图片不能超过 4MB')
    const ext = (file.split('.').pop() || '').toLowerCase()
    const mime = ext === 'jpg' ? 'jpeg' : ext === 'svg' ? 'svg+xml' : ext
    if (!['png', 'jpeg', 'webp', 'bmp', 'gif'].includes(mime)) throw new AppError('INVALID_INPUT', '仅支持 png / jpg / webp / bmp / gif 图片')
    const dataUrl = `data:image/${mime};base64,${fs.readFileSync(file).toString('base64')}`
    return { name: file.split(/[\\/]/).pop() || file, size: stat.size, dataUrl }
  })

  ipcMain.handle(IPC.windowMinimize, () => {
    deps.getWindow()?.minimize()
  })
  ipcMain.handle(IPC.windowToggleMaximize, () => {
    const w = deps.getWindow()
    if (!w) return false
    if (w.isMaximized()) w.unmaximize()
    else w.maximize()
    return w.isMaximized()
  })
  ipcMain.handle(IPC.windowClose, () => {
    deps.getWindow()?.close()
  })
  // 禁止经系统默认程序触发可执行/脚本类文件，防止渲染层借 openPath 启动任意程序。
  // 扩展名黑名单、UNC/ADS 词法校验统一在 @shared/local-open-policy 中维护。
  // 仅允许打开「客户端自己下载的更新安装包」这一处例外（安全修复 L-01 的配套白名单）。
  const TRUSTED_INSTALLER_DIR = path.resolve(app.getPath('userData'), 'updates')
  ipcMain.handle(IPC.appOpenPath, async (_e, p: string) => {
    // 所有词法校验必须在 fs.stat 之前完成：UNC（含正斜杠/设备路径）会触发 SMB 访问并泄露 NTLM。
    if (isUnsafeOpenPath(p)) throw new AppError('INVALID_INPUT', '非法路径或不允许访问网络/设备路径')
    const abs = path.resolve(p.trim())
    if (isUnsafeOpenPath(abs)) throw new AppError('INVALID_INPUT', '非法路径或不允许访问网络/设备路径')
    // 目录必须显式放行：诊断包导出在压缩失败时会回退为目录（diagnostics-<stamp>），
    // SettingsPage 会用本通道打开它；且 shell.openPath 打开目录只会弹出资源管理器，不会执行程序。
    // 注意：无扩展名的普通文件仍然拒绝，避免「evil」这类无后缀可执行体绕过。
    let isDirectory = false
    let realPath = abs
    try {
      const nodeFs = await import('node:fs')
      isDirectory = nodeFs.statSync(abs).isDirectory()
      if (!isDirectory) realPath = nodeFs.realpathSync.native(abs)
    } catch {
      isDirectory = false
    }
    if (isDirectory) {
      await shell.openPath(abs)
      return
    }
    const ext = openTargetExt(abs)
    const realExt = openTargetExt(realPath)
    if (isDeniedOpenExt(ext) || isDeniedOpenExt(realExt)) {
      // 例外：客户端自己下载到 <userData>/updates 下的更新安装包（.exe/.msi）允许打开，
      // 否则「下载后直接安装」流程会被黑名单阻断。
      const isTrustedInstaller = (ext === '.exe' || ext === '.msi') && ext === realExt
      const realTrustedDir = (() => {
        try {
          return fs.realpathSync.native(TRUSTED_INSTALLER_DIR)
        } catch {
          return TRUSTED_INSTALLER_DIR
        }
      })()
      const insideTrusted = (() => {
        const rel = path.relative(realTrustedDir, realPath)
        return !!rel && !rel.startsWith('..') && !path.isAbsolute(rel) && !rel.includes('..' + path.sep)
      })()
      if (!(isTrustedInstaller && insideTrusted)) {
        throw new AppError('INVALID_INPUT', '不允许打开该类型文件')
      }
    }
    void shell.openPath(abs)
  })

  handle(IPC.appOpenExternal, async (p) => {
    const { url } = z.object({ url: z.string().url().max(2048) }).parse(p)
    if (!isAllowedExternalUrl(url, deps.update.feedUrl())) {
      throw new AppError('INVALID_INPUT', '该下载地址不在允许范围内')
    }
    await shell.openExternal(new URL(url).toString())
    return { ok: true }
  })

  handle(IPC.appShareWechat, (p) => {
    const req = z.object({ title: z.string().max(300).optional(), text: z.string().min(1).max(300000) }).parse(p)
    return deps.wechat.share(req.title, req.text)
  })

  handle(IPC.appWechatPoll, () => deps.wechat.pollLogin())

  handle(IPC.appWechatOpen, () => deps.wechat.openLogin())

  handle(IPC.wechatPasteSend, () => deps.wechat.pasteSend())

  handle(IPC.wechatCloseHelper, () => {
    deps.wechat.closeHelper()
    return { ok: true }
  })
}
