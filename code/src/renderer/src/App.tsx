import { useEffect, useState } from 'react'
import type { ChatAbortedPayload, ChatDeltaPayload, ChatDonePayload, ChatStatusPayload, ChatStepPayload, NotifyReadPayload } from '@shared/ipc'
import { IPC } from '@shared/ipc'
import type { AgentStatus, BootstrapData, NotificationItem, Session, Settings } from '@shared/types'
import { DEFAULT_SHORTCUTS, matchShortcut } from '@shared/shortcuts'
import { isBgColorCompatible } from '@shared/color'
import { call, on } from './api'
import { useAgentStore } from './stores/agent.store'
import { useAuthStore } from './stores/auth.store'
import { useChatStore } from './stores/chat.store'
import { useSessionStore } from './stores/session.store'
import { useSettingsStore } from './stores/settings.store'
import { useUiStore } from './stores/ui.store'
import { TitleBar } from './components/TitleBar'
import { RailNav, type NavKey } from './components/RailNav'
import { SessionPanel, SessionRail } from './components/SessionPanel'
import { ChatView } from './components/ChatView'
import { Inspector } from './components/Inspector'
import { ModuleView } from './components/ModuleView'
import { ModalHost, PopoverHost } from './components/Modals'
import { ToastHost } from './components/ToastHost'

export default function App(): React.JSX.Element {
  const nav = useUiStore((s) => s.nav)
  const setNav = useUiStore((s) => s.setNav)
  const sessionPanelOpen = useUiStore((s) => s.sessionPanelOpen)
  const inspectorOpen = useUiStore((s) => s.inspectorOpen)
  const [ready, setReady] = useState(false)
  const splitSessionId = useUiStore((s) => s.splitSessionId)
  const activeId = useSessionStore((s) => s.activeId)
  const sessionList = useSessionStore((s) => s.sessions)
  const showSplit = !!splitSessionId && splitSessionId !== activeId && sessionList.some((x) => x.id === splitSessionId)
  const themePref = useSettingsStore((s) => s.settings?.theme || 'system')
  const bgMode = useSettingsStore((s) => s.settings?.bgMode || 'default')
  const bgColor = useSettingsStore((s) => s.settings?.bgColor || '#f4f6fa')
  const bgImage = useSettingsStore((s) => s.settings?.bgImage || '')
  const [resolvedTheme, setResolvedTheme] = useState<'light' | 'dark'>(() => (themePref === 'dark' ? 'dark' : 'light'))

  useEffect(() => {
    const mq = window.matchMedia('(prefers-color-scheme: dark)')
    const apply = (): void => {
      const effective = themePref === 'system' ? (mq.matches ? 'dark' : 'light') : themePref
      document.documentElement.dataset.theme = effective
      document.documentElement.style.colorScheme = effective
      setResolvedTheme(effective)
    }
    apply()
    if (themePref === 'system') {
      mq.addEventListener('change', apply)
      return () => mq.removeEventListener('change', apply)
    }
    return undefined
  }, [themePref])

  useEffect(() => {
    const root = document.documentElement
    // 深色主题下浅色自定义背景会导致浅底浅字，自动退回主题默认背景
    const compatible = bgMode !== 'color' || isBgColorCompatible(resolvedTheme, bgColor)
    const appliedBg = compatible ? bgMode : 'default'
    root.dataset.bg = appliedBg
    if (appliedBg === 'color') root.style.setProperty('--custom-bg-color', bgColor)
    else root.style.removeProperty('--custom-bg-color')
    if (appliedBg === 'image' && bgImage) root.style.setProperty('--custom-bg-image', `url("${bgImage}")`)
    else root.style.removeProperty('--custom-bg-image')
  }, [bgMode, bgColor, bgImage, resolvedTheme])

  // 启动时修正已保存的不兼容背景配置（如深色主题 + 浅色自定义背景）
  useEffect(() => {
    if (!ready || themePref === 'system') return
    if (bgMode !== 'color' || isBgColorCompatible(resolvedTheme, bgColor)) return
    call<Settings>(IPC.settingsSet, { bgMode: 'default' })
      .then((saved) => {
        useSettingsStore.getState().setSettings(saved)
        useUiStore.getState().toast('已恢复主题默认背景（当前主题不适用于该自定义背景色）')
      })
      .catch(() => {
        // 保存失败时运行时仍按兼容逻辑忽略该背景色
      })
  }, [ready, themePref, resolvedTheme, bgMode, bgColor])

  useEffect(() => {
    const offs: (() => void)[] = []
    const agent = useAgentStore.getState()
    const session = useSessionStore.getState()
    const chat = useChatStore.getState()
    const ui = useUiStore.getState()
    const settings = useSettingsStore.getState()
    const auth = useAuthStore.getState()

    offs.push(
      on<ChatStatusPayload>(IPC.evtChatStatus, (p) => chat.applyStatus(p)),
      on<ChatDeltaPayload>(IPC.evtChatDelta, (p) => chat.applyDelta(p)),
      on<ChatStepPayload>(IPC.evtChatStep, (p) => chat.applyStep(p)),
      on<ChatDonePayload>(IPC.evtChatDone, (p) => chat.applyDone(p)),
      on<ChatAbortedPayload>(IPC.evtChatAborted, (p) => chat.applyAborted(p)),
      on<Session>(IPC.evtSessionChanged, (s) => session.applyChanged(s)),
      on<{ id: string }>(IPC.evtSessionRemoved, (p) => {
        session.applyRemoved(p.id)
        chat.dropSession(p.id)
        if (useUiStore.getState().splitSessionId === p.id) useUiStore.getState().setSplitSession(null)
      }),
      on<AgentStatus>(IPC.evtAgentStatus, (s) => agent.setStatus(s)),
      on<{ item: NotificationItem; unread: number }>(IPC.evtNotifyNew, (p) => {
        ui.addNotification(p.item, p.unread)
        ui.toast(p.item.title)
      }),
      on<NotifyReadPayload>(IPC.evtNotifyRead, (p) => ui.setUnread(p.unread))
    )

    call<BootstrapData>(IPC.appBootstrap)
      .then((data) => {
        auth.setUser(data.user || null)
        agent.setAll(data.agents, data.statuses)
        agent.setAppVersion(data.appVersion || '1.0.0')
        session.setSessions(data.sessions)
        ui.setNotifications(data.notifications, data.unread)
        settings.setSettings(data.settings)
        setReady(true)
      })
      .catch((e) => {
        console.error('bootstrap failed', e)
        setReady(true)
      })

    return () => offs.forEach((off) => off())
  }, [])

  // 全局点击关闭浮层
  useEffect(() => {
    const onDocClick = (e: MouseEvent): void => {
      const target = e.target as HTMLElement
      const keep =
        target.closest('.popover') ||
        target.closest('#btnModel') ||
        target.closest('#btnMode') ||
        target.closest('[data-nav="notify"]') ||
        target.closest('[data-nav="menu"]') ||
        target.closest('.notify-panel')
      if (!keep) {
        const ui = useUiStore.getState()
        if (ui.popover) ui.setPopover(null)
        if (ui.notifyOpen) ui.setNotifyOpen(false)
      }
    }
    document.addEventListener('mousedown', onDocClick)
    return () => document.removeEventListener('mousedown', onDocClick)
  }, [])

  // 快捷键（支持设置中自定义）
  useEffect(() => {
    const toggleThemeByShortcut = async (): Promise<void> => {
      const st = useSettingsStore.getState().settings
      const pref = st?.theme || 'system'
      const effective = pref === 'system' ? (window.matchMedia('(prefers-color-scheme: dark)').matches ? 'dark' : 'light') : pref
      const next = effective === 'dark' ? 'light' : 'dark'
      try {
        const saved = await call<Settings>(IPC.settingsSet, { theme: next })
        useSettingsStore.getState().setSettings(saved)
        useUiStore.getState().toast(`已切换为${next === 'dark' ? '深色' : '浅色'}主题`)
      } catch (e) {
        useUiStore.getState().toast(e instanceof Error ? e.message : '主题切换失败')
      }
    }
    const onKey = (e: KeyboardEvent): void => {
      if (e.key === 'Escape') {
        const ui = useUiStore.getState()
        if (ui.modal) ui.closeModal()
        else if (ui.popover) ui.setPopover(null)
        else if (ui.notifyOpen) ui.setNotifyOpen(false)
        return
      }
      const st = useSettingsStore.getState().settings
      const sc = {
        newSession: st?.shortcutNewSession || DEFAULT_SHORTCUTS.newSession,
        search: st?.shortcutSearch || DEFAULT_SHORTCUTS.search,
        toggleTheme: st?.shortcutToggleTheme || DEFAULT_SHORTCUTS.toggleTheme,
        openSettings: st?.shortcutOpenSettings || DEFAULT_SHORTCUTS.openSettings
      }
      if (matchShortcut(e, sc.newSession)) {
        e.preventDefault()
        useUiStore.getState().openModal({ kind: 'newSession' })
        return
      }
      if (matchShortcut(e, sc.search)) {
        const el = document.getElementById('searchInput') as HTMLInputElement | null
        if (el) {
          e.preventDefault()
          el.focus()
        }
        return
      }
      if (matchShortcut(e, sc.toggleTheme)) {
        e.preventDefault()
        void toggleThemeByShortcut()
        return
      }
      if (matchShortcut(e, sc.openSettings)) {
        e.preventDefault()
        const ui = useUiStore.getState()
        ui.setPopover(null)
        ui.setNav('settings')
      }
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [])

  if (!ready) {
    return (
      <div className="window">
        <TitleBar />
        <div className="body loading-body">正在启动 Dawnstack…</div>
      </div>
    )
  }

  return (
    <div className="window" onMouseDown={() => useUiStore.getState().setPopover(null)}>
      <TitleBar />
      <div className="body">
        <RailNav nav={nav} onNav={setNav} />
        {nav === 'chat' ? (
          <div className="chat-layout">
            {sessionPanelOpen ? (
              <SessionPanel
                onSelect={(id) => {
                  useSessionStore.getState().setActive(id)
                  void useChatStore.getState().load(id)
                }}
              />
            ) : (
              <SessionRail />
            )}
            <div className="chat-panes">
              <ChatView key={`main-${activeId || 'none'}`} />
              {showSplit && (
                <ChatView
                  key={`split-${splitSessionId}`}
                  sessionId={splitSessionId || undefined}
                  isSplit
                  onCloseSplit={() => useUiStore.getState().setSplitSession(null)}
                />
              )}
            </div>
            {inspectorOpen && <Inspector />}
          </div>
        ) : (
          <ModuleView nav={nav} onNavigate={setNav} />
        )}
      </div>
      <PopoverHost />
      <ModalHost />
      <ToastHost />
    </div>
  )
}
