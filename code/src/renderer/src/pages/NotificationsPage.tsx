import { useEffect, useState } from 'react'
import { formatNotificationTime } from '@shared/format'
import { IPC } from '@shared/ipc'
import type { NotificationItem } from '@shared/types'
import { call } from '../api'
import { useUiStore, type NavKey } from '../stores/ui.store'
import { ModuleHead } from '../components/ModuleHead'
import { Icon } from '../components/icons'

const TYPE_LABEL: Record<NotificationItem['type'], string> = { ok: '任务完成', info: '系统通知', err: '异常告警' }
const TYPE_MARK: Record<NotificationItem['type'], string> = { ok: '✓', info: 'i', err: '!' }

export function NotificationsPage({ onNavigate }: { onNavigate: (nav: NavKey) => void }): React.JSX.Element {
  const notifications = useUiStore((s) => s.notifications)
  const unread = useUiStore((s) => s.unread)
  const setUnread = useUiStore((s) => s.setUnread)
  const [selectedId, setSelectedId] = useState<string | null>(null)
  const [busy, setBusy] = useState(false)

  useEffect(() => {
    let cancelled = false
    call<NotificationItem[]>(IPC.notifyList)
      .then((list) => {
        if (cancelled) return
        useUiStore.setState({ notifications: list, unread: list.filter((n) => !n.read).length })
      })
      .catch(() => {
        // 保留 bootstrap 已加载的列表
      })
    return () => {
      cancelled = true
    }
  }, [])

  const active = notifications.find((n) => n.id === selectedId) || notifications[0] || null

  const markRead = async (id?: string): Promise<void> => {
    if (busy) return
    setBusy(true)
    try {
      const res = await call<{ unread: number }>(IPC.notifyMarkRead, id ? { id } : { all: true })
      setUnread(res.unread)
      useUiStore.setState((s) => ({
        notifications: s.notifications.map((n) => (id ? (n.id === id ? { ...n, read: true } : n) : { ...n, read: true }))
      }))
    } catch {
      // ignore
    } finally {
      setBusy(false)
    }
  }

  const select = (item: NotificationItem): void => {
    setSelectedId(item.id)
    if (!item.read) void markRead(item.id)
  }

  return (
    <main className="module notify-page">
      <ModuleHead
        kicker="工作台 / 消息"
        title="通知消息"
        sub="查看任务执行结果与系统告警；点击消息可查看完整详情，未读消息会自动标记为已读。"
        actions={
          <>
            <button className="btn small" id="notifyReadAll" disabled={busy || unread === 0} onClick={() => void markRead()}>
              <Icon name="check" size={12} />
              全部已读
            </button>
            <button className="btn small" data-nav="chat" onClick={() => onNavigate('chat')}>
              <Icon name="chat" size={12} />
              返回会话
            </button>
          </>
        }
      />
      <div className="module-body notify-body">
        <div className="notify-layout">
          <div className="record-list notify-list">
            <div className="record-list-head">
              <strong>消息列表</strong>
              <span>{notifications.length} 条 · {unread} 条未读</span>
            </div>
            <div className="record-list-body">
              {notifications.length === 0 && <div className="notify-empty">暂无通知消息</div>}
              {notifications.map((n) => (
                <button
                  key={n.id}
                  type="button"
                  className={`notify-card ${n.read ? '' : 'unread'} ${active?.id === n.id ? 'on' : ''}`}
                  data-notify-id={n.id}
                  onClick={() => select(n)}
                >
                  <span className={`notify-dot ${n.type}`}>{TYPE_MARK[n.type]}</span>
                  <span className="notify-card-main">
                    <span className="notify-card-title">{n.title}</span>
                    <span className="notify-card-meta">
                      {TYPE_LABEL[n.type]} · {formatNotificationTime(n.createdAt)}
                    </span>
                  </span>
                  {!n.read && <i className="notify-unread-dot" title="未读" />}
                </button>
              ))}
            </div>
          </div>
          <div className="notify-detail" id="notifyDetail">
            {active ? (
              <>
                <div className="notify-detail-head">
                  <span className={`notify-dot lg ${active.type}`}>{TYPE_MARK[active.type]}</span>
                  <div style={{ minWidth: 0 }}>
                    <h2 className="notify-detail-title">{active.title}</h2>
                    <div className="notify-detail-meta">
                      {TYPE_LABEL[active.type]} · {formatNotificationTime(active.createdAt)} · {active.read ? '已读' : '未读'}
                    </div>
                  </div>
                </div>
                <div className="notify-detail-body">
                  {active.detail
                    ? active.detail.split(/\r?\n/).map((line, i) => (
                        <p key={i} className="notify-detail-line">
                          {line || '\u00a0'}
                        </p>
                      ))
                    : '该消息没有更多详情。'}
                </div>
                <div className="notify-detail-foot">消息 ID：{active.id}</div>
              </>
            ) : (
              <div className="notify-empty-detail">
                <Icon name="bell" size={22} />
                <span>选择左侧消息查看详情</span>
              </div>
            )}
          </div>
        </div>
      </div>
    </main>
  )
}
