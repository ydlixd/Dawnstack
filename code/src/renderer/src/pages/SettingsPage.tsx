import { useEffect, useState } from 'react'
import { IPC } from '@shared/ipc'
import { DEFAULT_SHORTCUTS } from '@shared/shortcuts'
import type { Settings } from '@shared/types'
import { call } from '../api'
import { useSettingsStore } from '../stores/settings.store'
import { useUiStore } from '../stores/ui.store'
import { Icon } from '../components/icons'
import { ModuleHead } from '../components/ModuleHead'

type ShortcutKey = 'shortcutNewSession' | 'shortcutSearch' | 'shortcutToggleTheme' | 'shortcutOpenSettings'
type ShortcutDraft = Record<ShortcutKey, string>

const LOG_RETENTION_OPTIONS = [1, 3, 7, 14, 30]

function SwitchRow({
  title,
  desc,
  checked,
  onChange
}: {
  title: string
  desc: string
  checked: boolean
  onChange: (v: boolean) => void
}): React.JSX.Element {
  return (
    <div className="setting-row">
      <div className="setting-main">
        <div className="setting-title">{title}</div>
        <div className="setting-desc">{desc}</div>
      </div>
      <label className="switch">
        <input type="checkbox" checked={checked} onChange={(e) => onChange(e.target.checked)} />
        <span />
      </label>
    </div>
  )
}

/**
 * 统一设置页：外观与界面、通知与启动、快捷键、日志与诊断。
 * 自定义模型 / 默认模型归「模型」节点；引擎安装与检测归「引擎库」；云端协作与自动同步归「协作」；
 * 关于、安装包校验与检查更新保留在主菜单各自的入口。这里不再重复这些内容。
 */
export function SettingsPage(): React.JSX.Element {
  const settings = useSettingsStore((s) => s.settings)
  const setSettings = useSettingsStore((s) => s.setSettings)
  const toast = useUiStore((s) => s.toast)
  const [busy, setBusy] = useState(false)
  const [shortcuts, setShortcuts] = useState<ShortcutDraft>(() => ({
    shortcutNewSession: settings?.shortcutNewSession || DEFAULT_SHORTCUTS.newSession,
    shortcutSearch: settings?.shortcutSearch || DEFAULT_SHORTCUTS.search,
    shortcutToggleTheme: settings?.shortcutToggleTheme || DEFAULT_SHORTCUTS.toggleTheme,
    shortcutOpenSettings: settings?.shortcutOpenSettings || DEFAULT_SHORTCUTS.openSettings
  }))

  useEffect(() => {
    setShortcuts({
      shortcutNewSession: settings?.shortcutNewSession || DEFAULT_SHORTCUTS.newSession,
      shortcutSearch: settings?.shortcutSearch || DEFAULT_SHORTCUTS.search,
      shortcutToggleTheme: settings?.shortcutToggleTheme || DEFAULT_SHORTCUTS.toggleTheme,
      shortcutOpenSettings: settings?.shortcutOpenSettings || DEFAULT_SHORTCUTS.openSettings
    })
  }, [settings?.shortcutNewSession, settings?.shortcutSearch, settings?.shortcutToggleTheme, settings?.shortcutOpenSettings])

  const patch = async (p: Partial<Settings>, successMessage?: string): Promise<void> => {
    if (!settings || busy) return
    setBusy(true)
    try {
      const saved = await call<Settings>(IPC.settingsSet, p)
      setSettings(saved)
      if (successMessage) toast(successMessage)
    } catch (e) {
      toast(e instanceof Error ? e.message : '保存失败')
    } finally {
      setBusy(false)
    }
  }

  const cleanupLogs = async (): Promise<void> => {
    try {
      const res = await call<{ removed: number; days: number }>(IPC.appCleanupLogs)
      toast(`已清理 ${res.removed} 个超过 ${res.days} 天的日志文件`)
    } catch (e) {
      toast(e instanceof Error ? e.message : '清理日志失败')
    }
  }

  const exportDiagnostics = async (): Promise<void> => {
    try {
      const res = await call<{ path: string; files: number; message: string }>(IPC.appExportDiagnostics)
      toast(res.message)
      try {
        await call(IPC.appOpenPath, res.path)
      } catch {
        // 打开目录失败不影响导出结果
      }
    } catch (e) {
      toast(e instanceof Error ? e.message : '导出诊断包失败')
    }
  }

  const theme = settings?.theme || 'system'
  const themes: { key: 'light' | 'dark' | 'system'; label: string }[] = [
    { key: 'light', label: '浅色' },
    { key: 'dark', label: '深色' },
    { key: 'system', label: '跟随系统' }
  ]

  const defaults: ShortcutDraft = {
    shortcutNewSession: DEFAULT_SHORTCUTS.newSession,
    shortcutSearch: DEFAULT_SHORTCUTS.search,
    shortcutToggleTheme: DEFAULT_SHORTCUTS.toggleTheme,
    shortcutOpenSettings: DEFAULT_SHORTCUTS.openSettings
  }
  const shortcutsDirty = (Object.keys(defaults) as ShortcutKey[]).some((k) => shortcuts[k] !== defaults[k])
  const saveShortcuts = async (): Promise<void> => {
    if (!settings || busy || !shortcutsDirty) return
    await patch({ ...shortcuts }, '快捷键已保存')
  }

  const logDays = Number(settings?.logRetentionDays) || 7
  const logOptions = [...new Set([...LOG_RETENTION_OPTIONS, logDays])].sort((a, b) => a - b)

  return (
    <main className="module">
      <ModuleHead
        kicker="工作台 / 设置"
        title="设置"
        sub="外观与界面、通知与启动、快捷键和本地日志。所有变更只保存在本机工作区。"
        actions={
          <span className="count-badge">
            <i />
            本地工作区
          </span>
        }
      />
      <div className="module-body">
        <div className="settings-grid">
          <div className="settings-col">
            <div className="settings-card">
              <div className="settings-card-head">
                <span className="settings-ico">
                  <Icon name="sun" size={16} />
                </span>
                <div>
                  <div className="settings-title">外观与界面</div>
                  <div className="settings-desc">主题切换即时生效；背景颜色或图片可在右下角外观按钮中调整。</div>
                </div>
              </div>
              <div className="theme-options">
                {themes.map((t) => (
                  <button
                    key={t.key}
                    className={`theme-option ${theme === t.key ? 'on' : ''}`}
                    onClick={() => void patch({ theme: t.key }, `已切换为${t.label}主题`)}
                  >
                    <div className={`theme-thumb ${t.key}`} />
                    <span className="theme-label">{t.label}</span>
                  </button>
                ))}
              </div>
              <div className="settings-field" style={{ marginTop: 12 }}>
                <label>界面字体大小（全局）</label>
                <select
                  id="uiScaleSelect"
                  value={String(Math.round((settings?.uiScale || 1) * 100))}
                  onChange={(e) => void patch({ uiScale: Number(e.target.value) / 100 }, '界面字体大小已更新')}
                >
                  <option value="80">80% · 更小</option>
                  <option value="90">90% · 偏小</option>
                  <option value="100">100% · 标准</option>
                  <option value="110">110% · 偏大</option>
                  <option value="120">120% · 大</option>
                  <option value="130">130% · 特大</option>
                </select>
                <span className="settings-tip" style={{ fontSize: 10.5 }}>
                  范围 80%–130%，较大的字号会相应减少单屏可见内容。
                </span>
              </div>
            </div>

            <div className="settings-card">
              <div className="settings-card-head">
                <span className="settings-ico">
                  <Icon name="command" size={16} />
                </span>
                <div>
                  <div className="settings-title">快捷键</div>
                  <div className="settings-desc">全局生效，格式如 Ctrl+N / Ctrl+Shift+T。</div>
                </div>
              </div>
              <div className="settings-field-grid">
                <div className="settings-field">
                  <label>新建会话</label>
                  <input
                    type="text"
                    value={shortcuts.shortcutNewSession}
                    placeholder={DEFAULT_SHORTCUTS.newSession}
                    onChange={(e) => setShortcuts({ ...shortcuts, shortcutNewSession: e.target.value })}
                  />
                </div>
                <div className="settings-field">
                  <label>搜索会话</label>
                  <input
                    type="text"
                    value={shortcuts.shortcutSearch}
                    placeholder={DEFAULT_SHORTCUTS.search}
                    onChange={(e) => setShortcuts({ ...shortcuts, shortcutSearch: e.target.value })}
                  />
                </div>
                <div className="settings-field">
                  <label>切换深浅主题</label>
                  <input
                    type="text"
                    value={shortcuts.shortcutToggleTheme}
                    placeholder={DEFAULT_SHORTCUTS.toggleTheme}
                    onChange={(e) => setShortcuts({ ...shortcuts, shortcutToggleTheme: e.target.value })}
                  />
                </div>
                <div className="settings-field">
                  <label>打开设置</label>
                  <input
                    type="text"
                    value={shortcuts.shortcutOpenSettings}
                    placeholder={DEFAULT_SHORTCUTS.openSettings}
                    onChange={(e) => setShortcuts({ ...shortcuts, shortcutOpenSettings: e.target.value })}
                    onKeyDown={(e) => {
                      if (e.key === 'Enter') void saveShortcuts()
                    }}
                  />
                </div>
              </div>
              <div style={{ display: 'flex', justifyContent: 'flex-end', alignItems: 'center', gap: 8, marginTop: 11 }}>
                <button className="btn ghost" disabled={busy || !shortcutsDirty} onClick={() => setShortcuts(defaults)}>
                  恢复默认值
                </button>
                <button className="btn primary" disabled={busy || !shortcutsDirty} onClick={() => void saveShortcuts()}>
                  <Icon name="check" size={12} />
                  {busy ? '保存中…' : '保存快捷键'}
                </button>
              </div>
            </div>
          </div>

          <div className="settings-col">
            <div className="settings-card">
              <div className="settings-card-head">
                <span className="settings-ico">
                  <Icon name="bell" size={16} />
                </span>
                <div>
                  <div className="settings-title">通知与启动</div>
                  <div className="settings-desc">这些开关立即生效，只影响之后的新会话和应用启动。</div>
                </div>
              </div>
              <SwitchRow
                title="执行结束后发送桌面通知"
                desc="任务完成或失败时提醒，通知不包含对话正文。"
                checked={!!settings?.notifyOnComplete}
                onChange={(v) => void patch({ notifyOnComplete: v }, v ? '已开启完成通知' : '已关闭完成通知')}
              />
              <SwitchRow
                title="新建会话默认开启独立上下文"
                desc="每个新会话拥有独立的上下文与执行记录。"
                checked={settings?.independentContextDefault !== false}
                onChange={(v) => void patch({ independentContextDefault: v }, '已保存新会话默认行为')}
              />
              <SwitchRow
                title="启动时自动检查更新"
                desc="登录后检查服务端版本，发现更新时提示并应用补丁。"
                checked={settings?.autoCheckUpdate !== false}
                onChange={(v) => void patch({ autoCheckUpdate: v }, v ? '已开启自动检查更新' : '已关闭自动检查更新')}
              />
            </div>

            <div className="settings-card">
              <div className="settings-card-head">
                <span className="settings-ico">
                  <Icon name="database" size={16} />
                </span>
                <div>
                  <div className="settings-title">日志与诊断</div>
                  <div className="settings-desc">日志只保存在本地；诊断包不含 API Key 与消息正文。</div>
                </div>
              </div>
              <div className="setting-row">
                <div className="setting-main">
                  <div className="setting-title">日志保留天数</div>
                  <div className="setting-desc">超过该天数的日志会自动清理。</div>
                </div>
                <select
                  className="input"
                  style={{ width: 92, height: 30, flex: 'none' }}
                  value={logDays}
                  onChange={(e) => void patch({ logRetentionDays: Number(e.target.value) }, `日志保留 ${e.target.value} 天`)}
                >
                  {logOptions.map((d) => (
                    <option key={d} value={d}>
                      {d} 天
                    </option>
                  ))}
                </select>
              </div>
              <div style={{ display: 'flex', gap: 8, alignItems: 'center', marginTop: 10, flexWrap: 'wrap' }}>
                <button className="btn" onClick={() => void cleanupLogs()}>
                  <Icon name="trash" size={12} />
                  清理过期日志
                </button>
                <button className="btn" onClick={() => void exportDiagnostics()}>
                  <Icon name="file" size={12} />
                  导出诊断包
                </button>
                <span className="settings-tip" style={{ fontSize: 10.5 }}>
                  API Key 使用系统安全存储加密。
                </span>
              </div>
              <div className="settings-note">
                <Icon name="info" size={12} /> 默认模型与自定义模型在「模型」节点维护；引擎安装与检测在「引擎库」管理；云端协作与自动同步在「协作」页面配置；版本与安装包校验请从主菜单「关于」查看。
              </div>
            </div>
          </div>
        </div>
      </div>
    </main>
  )
}
