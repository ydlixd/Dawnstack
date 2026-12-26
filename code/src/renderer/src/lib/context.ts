import type { Message } from '@shared/types'

export const CONTEXT_WINDOW = 64000

export interface ContextLayer {
  name: string
  desc: string
  tokens: number
  color: string
  icon: string
}

export function kTokens(n: number): string {
  const value = Number(n) || 0
  if (value >= 1000000) return `${(value / 1000000).toFixed(1)}M`
  if (value >= 1000) return `${(value / 1000).toFixed(1).replace(/\.0$/, '')}k`
  return String(Math.round(value))
}

export function messageTokens(m: Message): number {
  if (m.totalTokens && m.totalTokens > 0) return m.totalTokens
  return Math.round((m.content || '').length / 2.2)
}

export function buildContext(messages: Message[], workDir?: string): { layers: ContextLayer[]; used: number; total: number } {
  const history = Math.max(600, messages.reduce((sum, m) => sum + messageTokens(m), 0))
  const layers: ContextLayer[] = [
    { name: '系统指令', desc: '角色定位、回答规范与工具边界', tokens: 2100, color: 'var(--indigo)', icon: 'shield' },
    { name: '工作区索引', desc: workDir || '未设置工作目录', tokens: workDir ? 3400 : 1200, color: 'var(--peri)', icon: 'folder' },
    { name: '会话历史', desc: '当前消息与关键决策', tokens: history, color: 'var(--coral)', icon: 'chat' },
    { name: '附件与引用', desc: '当前会话的附件与知识库引用', tokens: 500, color: 'var(--amber)', icon: 'paperclip' }
  ]
  return { layers, used: layers.reduce((sum, l) => sum + l.tokens, 0), total: CONTEXT_WINDOW }
}
