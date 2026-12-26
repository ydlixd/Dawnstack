import type { Message } from './types'

const pad = (n: number): string => String(n).padStart(2, '0')

/** 会话列表摘要：去除 Markdown 标记与换行，截断至 40 字符 */
export function previewOf(m?: Pick<Message, 'content'> | null): string {
  if (!m || !m.content) return '还没有消息'
  const text = m.content
    .replace(/```[\s\S]*?```/g, ' ')
    .replace(/[#>*`_\-]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
  return text ? text.slice(0, 40) : '还没有消息'
}

/** 时间标签：当天 HH:mm，非当天 M月D日 */
export function formatSessionTime(ts: number, now: number = Date.now()): string {
  const d = new Date(ts)
  const n = new Date(now)
  const sameDay = d.getFullYear() === n.getFullYear() && d.getMonth() === n.getMonth() && d.getDate() === n.getDate()
  return sameDay ? `${pad(d.getHours())}:${pad(d.getMinutes())}` : `${d.getMonth() + 1}月${d.getDate()}日`
}

/** 耗时：<60s 显示秒，否则显示 X 分 Y 秒 */
export function formatDuration(ms: number): string {
  const s = Math.max(0, Math.round(ms / 1000))
  if (s >= 60) {
    const m = Math.floor(s / 60)
    const rest = s % 60
    return rest > 0 ? `${m} 分 ${rest} 秒` : `${m} 分`
  }
  return `${s} 秒`
}

export function formatNotificationTime(ts: number, now: number = Date.now()): string {
  return formatSessionTime(ts, now)
}

export function truncate(text: string, max: number): string {
  if (text.length <= max) return text
  return text.slice(0, Math.max(0, max - 1)) + '…'
}

export function isSameDay(a: number, b: number): boolean {
  const da = new Date(a)
  const db = new Date(b)
  return da.getFullYear() === db.getFullYear() && da.getMonth() === db.getMonth() && da.getDate() === db.getDate()
}
