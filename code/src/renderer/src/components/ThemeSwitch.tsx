import { useEffect, useRef, useState } from 'react'
import type { BackgroundMode, Settings, ThemePreference } from '@shared/types'
import { IPC } from '@shared/ipc'
import { DARK_DEFAULT_BG, LIGHT_DEFAULT_BG, isBgColorCompatible } from '@shared/color'
import { call } from '../api'
import { useSettingsStore } from '../stores/settings.store'
import { useUiStore } from '../stores/ui.store'

const OPTIONS: { key: ThemePreference; icon: string; label: string; desc: string }[] = [
  { key: 'system', icon: '🖥', label: '跟随系统', desc: '自动跟随操作系统的深浅色' },
  { key: 'light', icon: '☀', label: '浅色', desc: '始终使用浅色主题' },
  { key: 'dark', icon: '🌙', label: '深色', desc: '始终使用深色主题' }
]

const BG_PRESETS = ['#f4f6fa', '#e8f3f1', '#fdf2e3', '#f3e8ff', '#e0f2fe', '#fde8e8', '#1e293b', '#0f172a']

/** 右下角悬浮主题切换：跟随系统 / 浅色 / 深色 + 自定义背景色/背景图片 */
export function ThemeSwitch(): React.JSX.Element {
  const settings = useSettingsStore((s) => s.settings)
  const pref = settings?.theme || 'system'
  const bgMode: BackgroundMode = settings?.bgMode || 'default'
  const bgColor = settings?.bgColor || '#f4f6fa'
  const bgImage = settings?.bgImage || ''
  const setSettings = useSettingsStore((s) => s.setSettings)
  const toast = useUiStore((s) => s.toast)
  const [open, setOpen] = useState(false)
  const [systemDark, setSystemDark] = useState(false)
  const [colorDraft, setColorDraft] = useState(bgColor)
  const wrapRef = useRef<HTMLDivElement>(null)

  useEffect(() => {
    setColorDraft(bgColor)
  }, [bgColor])

  useEffect(() => {
    const mq = window.matchMedia('(prefers-color-scheme: dark)')
    const sync = (): void => setSystemDark(mq.matches)
    sync()
    mq.addEventListener('change', sync)
    return () => mq.removeEventListener('change', sync)
  }, [])

  useEffect(() => {
    if (!open) return
    const onDoc = (e: MouseEvent): void => {
      if (wrapRef.current && !wrapRef.current.contains(e.target as Node)) setOpen(false)
    }
    document.addEventListener('mousedown', onDoc)
    return () => document.removeEventListener('mousedown', onDoc)
  }, [open])

  const effective = pref === 'system' ? (systemDark ? 'dark' : 'light') : pref
  const current = OPTIONS.find((o) => o.key === pref) || OPTIONS[0]
  const colorMismatch = bgMode === 'color' && !isBgColorCompatible(effective, bgColor)
  const shownBgMode: BackgroundMode = colorMismatch ? 'default' : bgMode
  const defaultBgForTheme = effective === 'dark' ? DARK_DEFAULT_BG : LIGHT_DEFAULT_BG

  const save = async (patch: Partial<Settings>, okText?: string): Promise<boolean> => {
    try {
      const next = await call<Settings>(IPC.settingsSet, patch)
      setSettings(next)
      if (okText) toast(okText)
      return true
    } catch (e) {
      toast(e instanceof Error ? e.message : '设置保存失败')
      return false
    }
  }

  const choose = async (key: ThemePreference): Promise<void> => {
    setOpen(false)
    const nextEffective = key === 'system' ? (systemDark ? 'dark' : 'light') : key
    const patch: Partial<Settings> = { theme: key }
    if (bgMode === 'color' && !isBgColorCompatible(nextEffective, bgColor)) patch.bgMode = 'default'
    const extra = patch.bgMode === 'default' ? '，已恢复默认背景' : ''
    await save(
      patch,
      (key === 'system' ? `已切换为跟随系统（当前${nextEffective === 'dark' ? '深色' : '浅色'}）` : `已切换为${OPTIONS.find((o) => o.key === key)?.label}主题`) + extra
    )
  }

  const pickImage = async (): Promise<void> => {
    try {
      const res = await call<{ name: string; dataUrl: string; size: number } | null>(IPC.dialogPickImage)
      if (!res) return
      await save({ bgMode: 'image', bgImage: res.dataUrl }, `已设置背景图片：${res.name}`)
    } catch (e) {
      toast(e instanceof Error ? e.message : '选择背景图片失败')
    }
  }

  const chooseBg = async (mode: BackgroundMode): Promise<void> => {
    if (mode === 'image' && !bgImage) {
      await pickImage()
      return
    }
    if (mode === 'color' && !isBgColorCompatible(effective, bgColor)) {
      const c = defaultBgForTheme
      await save({ bgMode: 'color', bgColor: c }, `已切换为背景色 ${c}`)
      return
    }
    await save({ bgMode: mode }, mode === 'default' ? '已恢复默认背景' : mode === 'color' ? '已切换为背景色' : '已切换为背景图片')
  }

  const applyColor = async (color: string): Promise<void> => {
    const c = /^#[0-9a-fA-F]{6}$/.test(color) ? color : '#f4f6fa'
    if (!isBgColorCompatible(effective, c)) {
      setColorDraft(bgColor)
      toast(effective === 'dark' ? '深色主题请选择较深的背景色，否则文字将无法看清' : '浅色主题请选择较浅的背景色，否则文字将无法看清')
      return
    }
    await save({ bgMode: 'color', bgColor: c }, `已切换背景色 ${c}`)
  }

  return (
    <div className="theme-wrap" ref={wrapRef}>
      {open && (
        <div className="theme-pop" role="menu" aria-label="主题切换">
          <div className="theme-pop-title">主题外观</div>
          {OPTIONS.map((o) => (
            <button
              key={o.key}
              className={`theme-opt ${pref === o.key ? 'active' : ''}`}
              role="menuitemradio"
              aria-checked={pref === o.key}
              data-theme-option={o.key}
              onClick={() => void choose(o.key)}
            >
              <span className="theme-opt-icon">{o.icon}</span>
              <span className="theme-opt-text">
                <span className="theme-opt-label">{o.label}</span>
                <span className="theme-opt-desc">{o.desc}</span>
              </span>
              {pref === o.key && <span className="theme-opt-tick">✓</span>}
            </button>
          ))}
          <div className="theme-pop-sep" />
          <div className="theme-pop-title">背景</div>
          <div className="theme-bg-modes">
            {(
              [
                { key: 'default', label: '默认' },
                { key: 'color', label: '纯色' },
                { key: 'image', label: '图片' }
              ] as { key: BackgroundMode; label: string }[]
            ).map((m) => (
              <button
                key={m.key}
                className={`theme-bg-mode ${shownBgMode === m.key ? 'active' : ''}`}
                data-bg-option={m.key}
                onClick={() => void chooseBg(m.key)}
              >
                {m.label}
              </button>
            ))}
          </div>
          {shownBgMode === 'color' && (
            <div className="theme-bg-color">
              <div className="theme-bg-color-row">
                <input
                  type="color"
                  id="bgColorPicker"
                  value={colorDraft}
                  onChange={(e) => setColorDraft(e.target.value)}
                  onBlur={() => {
                    if (colorDraft !== bgColor) void applyColor(colorDraft)
                  }}
                />
                <input
                  className="theme-bg-hex"
                  type="text"
                  value={colorDraft}
                  onChange={(e) => setColorDraft(e.target.value)}
                  onBlur={() => {
                    if (colorDraft !== bgColor) void applyColor(colorDraft)
                  }}
                />
              </div>
              <div className="theme-bg-swatches">
                {BG_PRESETS.map((c) => (
                  <button
                    key={c}
                    className={`theme-bg-swatch ${bgColor.toLowerCase() === c.toLowerCase() ? 'active' : ''}`}
                    style={{ background: c }}
                    title={c}
                    onClick={() => void applyColor(c)}
                  />
                ))}
              </div>
            </div>
          )}
          {shownBgMode === 'image' && (
            <div className="theme-bg-image-row">
              {bgImage ? <div className="theme-bg-thumb" style={{ backgroundImage: `url("${bgImage}")` }} /> : null}
              <button className="theme-bg-btn" id="btnPickBgImage" onClick={() => void pickImage()}>
                {bgImage ? '更换图片' : '选择图片'}
              </button>
              {bgImage ? (
                <button className="theme-bg-btn danger" onClick={() => void save({ bgMode: 'default', bgImage: '' }, '已清除背景图片')}>
                  清除
                </button>
              ) : null}
            </div>
          )}
        </div>
      )}
      <button
        className="theme-fab"
        title={`主题：${current.label}${pref === 'system' ? `（当前${effective === 'dark' ? '深色' : '浅色'}）` : ''}${shownBgMode !== 'default' ? ' · 自定义背景' : ''}`}
        aria-label="切换主题"
        id="themeSwitch"
        onClick={() => setOpen((v) => !v)}
      >
        <span className="theme-fab-icon">{effective === 'dark' ? '🌙' : '☀'}</span>
      </button>
    </div>
  )
}
