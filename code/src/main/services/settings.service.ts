import fs from 'node:fs'
import path from 'node:path'
import type { AgentKey, CustomModelConfig, Settings } from '@shared/types'
import { DEFAULT_NOTIFY_HEIGHT, DEFAULT_NOTIFY_WIDTH } from '@shared/models'
import { defaultAgentInstallDir } from '../utils/default-paths'
import { AGENTS } from '@shared/agents'
import { DEFAULT_SHORTCUTS, normalizeShortcut } from '@shared/shortcuts'
import { configurePortableSecret, decryptPortableSecret, encryptPortableSecret } from '../utils/portable-secret'

const DEFAULTS: Settings = {
  defaultModelBehavior: 'perSession',
  notifyOnComplete: true,
  logRetentionDays: 7,
  customAgentPaths: {},
  demoMode: true,
  cloud: { enabled: false, baseUrl: 'http://localhost:8080', autoSync: false },
  theme: 'system',
  uiScale: 1,
  customModels: [],
  newSessionModel: '',
  engineDefaultModels: {},
  engineModelInherit: {},
  engineFallbackModels: {},
  preferredNewSessionEngine: undefined,
  independentContextDefault: true,
  notifyPanelWidth: DEFAULT_NOTIFY_WIDTH,
  notifyPanelHeight: DEFAULT_NOTIFY_HEIGHT,
  bgMode: 'default',
  bgColor: '#f4f6fa',
  bgImage: '',
  agentInstallDir: defaultAgentInstallDir(),
  updateFeedUrl: '',
  autoCheckUpdate: true,
  shortcutNewSession: DEFAULT_SHORTCUTS.newSession,
  shortcutSearch: DEFAULT_SHORTCUTS.search,
  shortcutToggleTheme: DEFAULT_SHORTCUTS.toggleTheme,
  shortcutOpenSettings: DEFAULT_SHORTCUTS.openSettings
}

export interface SecretCodec {
  encrypt(text: string): string
  decrypt(text: string): string
}

function clampNum(v: unknown, min: number, max: number, fallback: number): number {
  const n = Number(v)
  if (!Number.isFinite(n)) return fallback
  return Math.min(max, Math.max(min, Math.round(n)))
}

function sanitizeCustomModels(list: CustomModelConfig[]): CustomModelConfig[] {
  if (!Array.isArray(list)) return []
  return list
    .map((c) => ({
      id: String(c.id || `cm_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 6)}`),
      name: String(c.name || '').trim().slice(0, 60),
      modelId: String(c.modelId || '').trim().slice(0, 120),
      baseUrl: String(c.baseUrl || '').trim().replace(/\/+$/, '').slice(0, 300),
      apiKey: String(c.apiKey || '').trim().slice(0, 300),
      agentKeys: Array.isArray(c.agentKeys)
        ? c.agentKeys.filter((k): k is AgentKey => typeof k === 'string' && Object.prototype.hasOwnProperty.call(AGENTS, k))
        : [],
      createdAt: Number(c.createdAt) || Date.now(),
      enabled: c.enabled !== false,
      inputPricePerM: Number.isFinite(Number(c.inputPricePerM)) ? Math.max(0, Math.min(100000, Number(c.inputPricePerM))) : 0,
      outputPricePerM: Number.isFinite(Number(c.outputPricePerM)) ? Math.max(0, Math.min(100000, Number(c.outputPricePerM))) : 0,
      protocol: ['openai', 'anthropic', 'gemini', 'ollama'].includes(String(c.protocol || '')) ? c.protocol : 'openai',
      ...(c.apiKeyState === 'undecryptable' || c.apiKeyState === 'missing' || c.apiKeyState === 'ok' ? { apiKeyState: c.apiKeyState } : {})
    }))
    .filter((c) => c.name && c.modelId && c.baseUrl)
}

function sanitizeEngineRecord<T>(raw: unknown, pick: (value: unknown) => T | undefined): Partial<Record<AgentKey, T>> {
  const out: Partial<Record<AgentKey, T>> = {}
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return out
  for (const key of Object.keys(AGENTS) as AgentKey[]) {
    const value = pick((raw as Record<string, unknown>)[key])
    if (value !== undefined) out[key] = value
  }
  return out
}

export class SettingsService {
  private settings: Settings
  private readonly file: string
  /**
   * 本机无法解密的自定义模型 API Key 密文（来自其他电脑 / 系统用户的 safeStorage）。
   * 键为模型 id；保存设置时若用户未重新输入 Key，则原样写回密文，避免误清空。
   */
  private readonly undecryptableKeys = new Map<string, string>()
  /** 配置文件中已有的可移植备份密文（apiKeyPortable），键为模型 id */
  private readonly portableKeys = new Map<string, string>()

  constructor(
    dataDir: string,
    demoModeDefault = true,
    private readonly secretCodec?: SecretCodec
  ) {
    this.file = path.join(dataDir, 'config.json')
    // 可移植备份改用本机密钥加密（位于 userData/.secret.key），须在读取模型前配置目录
    configurePortableSecret(dataDir)
    let loaded: Partial<Settings> = {}
    try {
      if (fs.existsSync(this.file)) loaded = JSON.parse(fs.readFileSync(this.file, 'utf8')) as Partial<Settings>
    } catch {
      loaded = {}
    }
    const rawModels = Array.isArray(loaded.customModels) ? loaded.customModels : []
    let migratedPlain = false
    let portableNeedsSave = false
    const decryptedModels = rawModels.map((c) => {
      const apiKey = String(c.apiKey || '')
      const portable = typeof (c as { apiKeyPortable?: unknown }).apiKeyPortable === 'string'
        ? String((c as { apiKeyPortable?: unknown }).apiKeyPortable)
        : ''
      if (typeof c.id === 'string' && c.id && portable) this.portableKeys.set(c.id, portable)
      // add by ydlixd 2026-12-22: 安全修复 M-04 配套修正，识别本机密钥密文前缀 loc:。
      // 原正则仅匹配 enc:|b64:，导致 safeStorage 不可用时写入的 loc: 密文不被解密，
      // 会被当作明文 API Key 直接发往上游（必然 401，且密文参与请求）。
      if (this.secretCodec && /^(enc|loc|b64):/.test(apiKey)) {
        try {
          const plain = this.secretCodec.decrypt(apiKey)
          // 老配置没有可移植备份：下次保存时补写，便于用户换电脑直接复制配置。
          if (!portable) portableNeedsSave = true
          return { ...c, apiKey: plain, apiKeyState: 'ok' as const }
        } catch {
          // 典型场景：把 config.json（或整个用户数据目录）从其他电脑复制过来。
          // 先用应用级可移植备份恢复；没有备份时才视为无法解密（旧版本复制的配置）。
          const recovered = decryptPortableSecret(portable)
          if (recovered) {
            portableNeedsSave = true
            return { ...c, apiKey: recovered, apiKeyState: 'ok' as const }
          }
          // 无法解密时不能静默当成空 Key 去请求（会得到 401）。
          if (typeof c.id === 'string' && c.id) this.undecryptableKeys.set(c.id, apiKey)
          return { ...c, apiKey: '', apiKeyState: 'undecryptable' as const }
        }
      }
      if (apiKey && !portable) portableNeedsSave = true
      if (this.secretCodec && apiKey) migratedPlain = true
      return { ...c, apiKeyState: (apiKey ? 'ok' : 'missing') as 'ok' | 'missing' }
    })
    this.settings = {
      ...DEFAULTS,
      demoMode: demoModeDefault,
      ...loaded,
      cloud: { ...DEFAULTS.cloud, ...(loaded.cloud || {}) },
      customModels: sanitizeCustomModels(decryptedModels),
      customAgentPaths: sanitizeEngineRecord(loaded.customAgentPaths, (v) => {
        const s = typeof v === 'string' ? v.trim() : ''
        return s ? s.slice(0, 1000) : undefined
      }),
      engineDefaultModels: sanitizeEngineRecord(loaded.engineDefaultModels, (v) => {
        const s = typeof v === 'string' ? v.trim() : ''
        return s || undefined
      }),
      engineModelInherit: sanitizeEngineRecord(loaded.engineModelInherit, (v) => (typeof v === 'boolean' ? v : undefined)),
      engineFallbackModels: sanitizeEngineRecord(loaded.engineFallbackModels, (v) => {
        const s = typeof v === 'string' ? v.trim() : ''
        return s || undefined
      }),
      preferredNewSessionEngine:
        typeof loaded.preferredNewSessionEngine === 'string' &&
        (Object.keys(AGENTS) as string[]).includes(loaded.preferredNewSessionEngine)
          ? (loaded.preferredNewSessionEngine as AgentKey)
          : undefined,
      independentContextDefault: loaded.independentContextDefault !== false
    }
    this.settings.notifyPanelWidth = clampNum(this.settings.notifyPanelWidth, 200, 420, DEFAULT_NOTIFY_WIDTH)
    this.settings.notifyPanelHeight = clampNum(this.settings.notifyPanelHeight, 120, 420, DEFAULT_NOTIFY_HEIGHT)
    this.settings.uiScale = Math.min(1.3, Math.max(0.8, Math.round((Number(this.settings.uiScale) || 1) * 100) / 100))
    this.settings.newSessionModel = String(this.settings.newSessionModel || '').trim()
    if (!this.settings.newSessionModel) {
      const firstEnabled = this.settings.customModels.find((c) => c.enabled !== false)
      if (firstEnabled) this.settings.newSessionModel = firstEnabled.modelId
    }
    this.settings.bgMode = ['default', 'color', 'image'].includes(this.settings.bgMode) ? this.settings.bgMode : 'default'
    this.settings.bgColor = /^#[0-9a-fA-F]{6}$/.test(String(this.settings.bgColor || '')) ? this.settings.bgColor : DEFAULTS.bgColor
    this.settings.bgImage = typeof this.settings.bgImage === 'string' ? this.settings.bgImage : ''
    this.settings.agentInstallDir = String(this.settings.agentInstallDir || '').trim() || defaultAgentInstallDir()
    this.settings.updateFeedUrl = String(this.settings.updateFeedUrl || '').trim()
    this.settings.autoCheckUpdate = this.settings.autoCheckUpdate !== false
    this.settings.shortcutNewSession = normalizeShortcut(String(this.settings.shortcutNewSession || '')) || DEFAULT_SHORTCUTS.newSession
    this.settings.shortcutSearch = normalizeShortcut(String(this.settings.shortcutSearch || '')) || DEFAULT_SHORTCUTS.search
    this.settings.shortcutToggleTheme = normalizeShortcut(String(this.settings.shortcutToggleTheme || '')) || DEFAULT_SHORTCUTS.toggleTheme
    this.settings.shortcutOpenSettings = normalizeShortcut(String(this.settings.shortcutOpenSettings || '')) || DEFAULT_SHORTCUTS.openSettings
    if (migratedPlain || portableNeedsSave) this.save()
  }

  get(): Settings {
    return {
      ...this.settings,
      customAgentPaths: { ...this.settings.customAgentPaths },
      cloud: { ...this.settings.cloud },
      customModels: this.settings.customModels.map((c) => ({ ...c, agentKeys: [...c.agentKeys] })),
      engineDefaultModels: { ...this.settings.engineDefaultModels },
      engineModelInherit: { ...this.settings.engineModelInherit },
      engineFallbackModels: { ...this.settings.engineFallbackModels },
      preferredNewSessionEngine: this.settings.preferredNewSessionEngine,
      independentContextDefault: this.settings.independentContextDefault,
      notifyPanelWidth: clampNum(this.settings.notifyPanelWidth, 200, 420, DEFAULT_NOTIFY_WIDTH),
      notifyPanelHeight: clampNum(this.settings.notifyPanelHeight, 120, 420, DEFAULT_NOTIFY_HEIGHT),
      uiScale: Math.min(1.3, Math.max(0.8, Math.round((Number(this.settings.uiScale) || 1) * 100) / 100)),
      agentInstallDir: String(this.settings.agentInstallDir || '').trim() || defaultAgentInstallDir(),
      updateFeedUrl: String(this.settings.updateFeedUrl || '').trim(),
      autoCheckUpdate: this.settings.autoCheckUpdate !== false,
      shortcutNewSession: this.settings.shortcutNewSession || DEFAULT_SHORTCUTS.newSession,
      shortcutSearch: this.settings.shortcutSearch || DEFAULT_SHORTCUTS.search,
      shortcutToggleTheme: this.settings.shortcutToggleTheme || DEFAULT_SHORTCUTS.toggleTheme,
      shortcutOpenSettings: this.settings.shortcutOpenSettings || DEFAULT_SHORTCUTS.openSettings
    }
  }

  update(patch: Partial<Settings>): Settings {
    const next: Settings = { ...this.settings, ...patch }
    if (!['perSession', 'global'].includes(next.defaultModelBehavior)) next.defaultModelBehavior = 'perSession'
    next.logRetentionDays = Math.min(30, Math.max(1, Math.round(Number(next.logRetentionDays) || 7)))
    next.cloud = { ...DEFAULTS.cloud, ...(patch.cloud || {}), ...(this.settings.cloud || {}) }
    if (patch.cloud) next.cloud = { ...this.settings.cloud, ...patch.cloud }
    next.cloud.baseUrl = (next.cloud.baseUrl || DEFAULTS.cloud.baseUrl).trim().replace(/\/+$/, '') || DEFAULTS.cloud.baseUrl
    if (!['system', 'light', 'dark'].includes(next.theme)) next.theme = DEFAULTS.theme
    if (patch.customModels !== undefined) next.customModels = sanitizeCustomModels(patch.customModels)
    if (patch.customModels !== undefined) {
      // 保持「无法解密」状态：用户没有重新输入 Key 时继续提示，并在保存时保留原密文。
      next.customModels = next.customModels.map((c) => {
        if (c.apiKey) {
          this.undecryptableKeys.delete(c.id)
          return { ...c, apiKeyState: 'ok' as const }
        }
        if (this.undecryptableKeys.has(c.id)) return { ...c, apiKeyState: 'undecryptable' as const }
        return { ...c, apiKeyState: 'missing' as const }
      })
    }
    if (patch.customAgentPaths !== undefined) {
      next.customAgentPaths = sanitizeEngineRecord(patch.customAgentPaths, (v) => {
        const s = typeof v === 'string' ? v.trim() : ''
        return s ? s.slice(0, 1000) : undefined
      })
    }
    if (patch.engineDefaultModels !== undefined) {
      next.engineDefaultModels = sanitizeEngineRecord(patch.engineDefaultModels, (v) => {
        const s = typeof v === 'string' ? v.trim() : ''
        return s || undefined
      })
    }
    if (patch.engineModelInherit !== undefined) {
      next.engineModelInherit = sanitizeEngineRecord(patch.engineModelInherit, (v) => (typeof v === 'boolean' ? v : undefined))
    }
    if (patch.engineFallbackModels !== undefined) {
      next.engineFallbackModels = sanitizeEngineRecord(patch.engineFallbackModels, (v) => {
        const s = typeof v === 'string' ? v.trim() : ''
        return s || undefined
      })
    }
    next.notifyPanelWidth = clampNum(next.notifyPanelWidth, 200, 420, DEFAULT_NOTIFY_WIDTH)
    next.notifyPanelHeight = clampNum(next.notifyPanelHeight, 120, 420, DEFAULT_NOTIFY_HEIGHT)
    next.uiScale = Math.min(1.3, Math.max(0.8, Math.round((Number(next.uiScale) || 1) * 100) / 100))
    if (!['default', 'color', 'image'].includes(next.bgMode)) next.bgMode = 'default'
    if (!/^#[0-9a-fA-F]{6}$/.test(String(next.bgColor || ''))) next.bgColor = DEFAULTS.bgColor
    if (typeof next.bgImage !== 'string') next.bgImage = ''
    next.agentInstallDir = String(next.agentInstallDir || '').trim() || defaultAgentInstallDir()
    next.updateFeedUrl = String(next.updateFeedUrl || '').trim()
    next.autoCheckUpdate = next.autoCheckUpdate !== false
    next.shortcutNewSession = normalizeShortcut(String(next.shortcutNewSession || '')) || DEFAULT_SHORTCUTS.newSession
    next.shortcutSearch = normalizeShortcut(String(next.shortcutSearch || '')) || DEFAULT_SHORTCUTS.search
    next.shortcutToggleTheme = normalizeShortcut(String(next.shortcutToggleTheme || '')) || DEFAULT_SHORTCUTS.toggleTheme
    next.shortcutOpenSettings = normalizeShortcut(String(next.shortcutOpenSettings || '')) || DEFAULT_SHORTCUTS.openSettings
    if (patch.customModels === undefined) next.customModels = this.settings.customModels
    if (patch.cloud === undefined) next.cloud = this.settings.cloud
    next.newSessionModel = String(next.newSessionModel || '').trim()
    if (!next.newSessionModel || !next.customModels.some((c) => c.enabled !== false && c.modelId === next.newSessionModel)) {
      const isPreset = Object.values(AGENTS).some((a) => a.models.includes(next.newSessionModel))
      if (!isPreset) next.newSessionModel = next.customModels.find((c) => c.enabled !== false)?.modelId || ''
    }
    this.settings = next
    this.save()
    return this.get()
  }

  private save(): void {
    try {
      fs.mkdirSync(path.dirname(this.file), { recursive: true })
      const toWrite: Settings = {
        ...this.settings,
        customModels: this.settings.customModels.map(({ apiKeyState: _apiKeyState, ...c }) => ({
          ...c,
          apiKey: c.apiKey
            ? this.secretCodec
              ? this.secretCodec.encrypt(c.apiKey)
              : c.apiKey
            : this.undecryptableKeys.get(c.id) || c.apiKey,
          // 可移植备份：用户把 config.json 复制到另一台电脑时，本机无法解密的安全存储密文可由它恢复。
          ...(c.apiKey
            ? { apiKeyPortable: encryptPortableSecret(c.apiKey) }
            : this.portableKeys.has(c.id)
              ? { apiKeyPortable: this.portableKeys.get(c.id) }
              : {})
        })),
      }
      fs.writeFileSync(this.file, JSON.stringify(toWrite, null, 2), 'utf8')
    } catch {
      // 配置写入失败不阻塞主流程
    }
  }
}
