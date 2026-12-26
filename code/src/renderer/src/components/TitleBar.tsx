import { BrandLogo, Icon } from './icons'
import { rawInvoke } from '../api'
import { IPC } from '@shared/ipc'
import { useSessionStore } from '../stores/session.store'
import { useUiStore } from '../stores/ui.store'

export function TitleBar(): React.JSX.Element {
  const active = useSessionStore((s) => s.sessions.find((x) => x.id === s.activeId))
  const workDir = active?.workDir || ''
  const unread = useUiStore((s) => s.unread)
  const nav = useUiStore((s) => s.nav)
  const popover = useUiStore((s) => s.popover)
  return (
    <div className="titlebar">
      <BrandLogo size={20} />
    <span className="tb-name">Dawnstack</span>
      <span className="tb-sep" />
      <span className="tb-path" title={workDir ? `当前工作目录：${workDir}` : '当前工作目录'}>
        <Icon name="folder" size={12} />
        <span>{workDir || '本地工作区'}</span>
      </span>
      <div className="tb-right">
        <span className="tb-mode">
          <i />
          本地工作区
        </span>
        <button
          className={`tb-icon-btn ${nav === 'notify' ? 'on' : ''}`}
          id="btnNotify"
          data-nav="notify"
          title="通知"
          onMouseDown={(e) => e.stopPropagation()}
          onClick={(e) => {
            e.stopPropagation()
            const ui = useUiStore.getState()
            ui.setPopover(null)
            ui.setNotifyOpen(false)
            ui.setNav('notify')
          }}
        >
          <Icon name="bell" size={15} />
          {unread > 0 && <span className="tb-badge">{unread > 99 ? '99+' : unread}</span>}
        </button>
        <button
          className={`tb-icon-btn ${popover === 'menu' ? 'on' : ''}`}
          id="btnMenu"
          data-nav="menu"
          title="主菜单"
          onMouseDown={(e) => e.stopPropagation()}
          onClick={(e) => {
            e.stopPropagation()
            const ui = useUiStore.getState()
            ui.setNotifyOpen(false)
            ui.setPopover(popover === 'menu' ? null : 'menu')
          }}
        >
          <Icon name="more" size={16} />
        </button>
        <span className="tb-divider" />
        <div className="win-btns">
          <button title="最小化" onClick={() => void rawInvoke(IPC.windowMinimize)}>
            <svg viewBox="0 0 12 12" width="11" height="11">
              <path d="M1 6h10" stroke="currentColor" strokeWidth="1.2" />
            </svg>
          </button>
          <button title="最大化" onClick={() => void rawInvoke(IPC.windowToggleMaximize)}>
            <svg viewBox="0 0 12 12" width="11" height="11" fill="none">
              <rect x="1.5" y="1.5" width="9" height="9" stroke="currentColor" strokeWidth="1.2" />
            </svg>
          </button>
          <button className="close" title="关闭" onClick={() => void rawInvoke(IPC.windowClose)}>
            <svg viewBox="0 0 12 12" width="11" height="11">
              <path d="M1.5 1.5l9 9M10.5 1.5l-9 9" stroke="currentColor" strokeWidth="1.2" />
            </svg>
          </button>
        </div>
      </div>
    </div>
  )
}
