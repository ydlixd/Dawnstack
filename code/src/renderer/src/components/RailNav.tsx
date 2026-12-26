import { useEffect, useRef, useState } from 'react'
import { IPC } from '@shared/ipc'
import { call } from '../api'
import { useAuthStore } from '../stores/auth.store'
import { useUiStore, type NavKey } from '../stores/ui.store'
import { BrandLogo, Icon } from './icons'

export type { NavKey }

interface RailNavProps {
  nav: NavKey
  onNav: (nav: NavKey) => void
}

const NAV_ITEMS: { key: NavKey; icon: string; title: string }[] = [
  { key: 'bot', icon: 'bot', title: 'Bot' },
  { key: 'chat', icon: 'chat', title: '会话' },
  { key: 'group', icon: 'team', title: '汇智' },
  { key: 'flow', icon: 'flow', title: '编排' },
  { key: 'stats', icon: 'stats', title: '统计' },
  // 知识库导航节点已屏蔽：不再暴露「知识库」入口，底层 KnowledgeService 与 IPC 保留。
  { key: 'engines', icon: 'engines', title: '引擎' },
  { key: 'models', icon: 'models', title: '模型' }
]
// 发布版本仅用于本地构建，正式安装包/增量包在编译期不会包含此导航项。
if (__DAWNSTACK_LOCAL_RELEASE__) NAV_ITEMS.splice(2, 0, { key: 'release', icon: 'share', title: '发布' })

export function RailNav({ nav, onNav }: RailNavProps): React.JSX.Element {
  const setNotifyOpen = useUiStore((s) => s.setNotifyOpen)
  const setPopover = useUiStore((s) => s.setPopover)
  const user = useAuthStore((s) => s.user)
  const [userOpen, setUserOpen] = useState(false)
  const [loggingOut, setLoggingOut] = useState(false)
  const userRef = useRef<HTMLDivElement>(null)

  useEffect(() => {
    if (!userOpen) return
    const onDoc = (e: MouseEvent): void => {
      if (userRef.current && !userRef.current.contains(e.target as Node)) setUserOpen(false)
    }
    document.addEventListener('mousedown', onDoc)
    return () => document.removeEventListener('mousedown', onDoc)
  }, [userOpen])

  const logout = async (): Promise<void> => {
    if (loggingOut) return
    setLoggingOut(true)
    try {
      await call(IPC.authLogout)
    } catch {
      setLoggingOut(false)
    }
  }

  const initial = user ? (user.displayName.trim().slice(0, 1) || user.username.slice(0, 1).toUpperCase()) : '?'
  const go = (key: NavKey): void => {
    onNav(key)
    setNotifyOpen(false)
    setPopover(null)
  }

  return (
    <aside className="rail">
      <div className="rail-logo">
        <BrandLogo size={40} />
      </div>
      <div className="rail-nav">
        {NAV_ITEMS.map((item) => (
          <button
            key={item.key}
            className={`rail-btn ${nav === item.key ? 'active' : ''}`}
            title={item.title}
            data-nav={item.key}
            onClick={() => go(item.key)}
          >
            <Icon name={item.icon} size={18} />
            <span>{item.title}</span>
          </button>
        ))}
      </div>
      <div className="rail-spacer" />
      <button
        className={`rail-btn rail-settings ${nav === 'settings' ? 'active' : ''}`}
        title="设置"
        data-nav="settings"
        onClick={() => go('settings')}
      >
        <Icon name="settings" size={18} />
        <span>设置</span>
      </button>
      {user ? (
        <div className="rail-user-wrap" ref={userRef}>
          <button
            className="rail-user"
            id="btnUser"
            title={`${user.displayName} · 已登录`}
            data-nav="user"
            onClick={(e) => {
              e.stopPropagation()
              setNotifyOpen(false)
              setPopover(null)
              setUserOpen((v) => !v)
            }}
          >
            {initial}
          </button>
          {userOpen && (
            <div className="user-pop" onMouseDown={(e) => e.stopPropagation()} onClick={(e) => e.stopPropagation()}>
              <div className="user-pop-head">
                <span className="user-pop-avatar">{initial}</span>
                <div style={{ minWidth: 0 }}>
                  <div className="user-pop-name">{user.displayName}</div>
                  <div className="user-pop-account">@{user.username} · 本地管理员</div>
                </div>
              </div>
              <div className="user-pop-status">
                <i />
                已登录系统
              </div>
              <button id="btnLogout" disabled={loggingOut} onClick={() => void logout()}>
                <Icon name="logOut" size={13} />
                {loggingOut ? '正在退出…' : '退出登录'}
              </button>
            </div>
          )}
        </div>
      ) : null}
    </aside>
  )
}
