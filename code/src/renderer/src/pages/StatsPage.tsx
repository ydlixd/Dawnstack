import { useEffect, useMemo, useState } from 'react'
import { AGENT_KEYS, resolveAgentManifest } from '@shared/agents'
import type { AgentKey, StatsAgentRow, StatsDailyPoint, StatsModelRow, StatsOverview } from '@shared/types'
import { IPC } from '@shared/ipc'
import { estimateCost, formatCost } from '@shared/tokens'
import { call } from '../api'
import { useSessionStore } from '../stores/session.store'
import { useAuthStore } from '../stores/auth.store'
import { useSettingsStore } from '../stores/settings.store'
import { kTokens } from '../lib/context'
import { AgentAvatar, Icon } from '../components/icons'
import { ModuleHead } from '../components/ModuleHead'

type RangeKey = '7' | '30'

/** 图表配色。全部使用 CSS 变量，随浅色 / 深色主题自动适配。 */
const CHART_COLORS = [
  'var(--sa-indigo)',
  'var(--sa-coral)',
  'var(--sa-teal)',
  'var(--sa-amber)',
  'var(--sa-violet)',
  'var(--sa-sky)',
  'var(--sa-rose)',
  'var(--sa-lime)'
]

function formatNumber(value: number): string {
  return Math.max(0, Number(value) || 0).toLocaleString('zh-CN')
}

function formatDateTime(value: number): string {
  const date = new Date(value)
  if (Number.isNaN(date.getTime())) return '—'
  const pad = (n: number): string => String(n).padStart(2, '0')
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}`
}

function formatCompactCount(value: number): string {
  const n = Math.max(0, Math.round(Number(value) || 0))
  return n >= 1000 ? kTokens(n) : String(n)
}

/** 把最大值向上取整到适合做四等分刻度的整数，保证 Token 轴标签不会出现重复的取整值。 */
function niceCeil(value: number): number {
  if (!Number.isFinite(value) || value <= 0) return 4
  const exponent = Math.floor(Math.log10(value))
  const base = Math.pow(10, exponent)
  const fraction = value / base
  const nice = fraction <= 1 ? 1 : fraction <= 2 ? 2 : fraction <= 4 ? 4 : fraction <= 5 ? 5 : fraction <= 8 ? 8 : 10
  return Math.max(4, Math.ceil((nice * base) / 4) * 4)
}

function smoothPath(points: { x: number; y: number }[]): string {
  if (!points.length) return ''
  let path = `M ${points[0].x.toFixed(2)} ${points[0].y.toFixed(2)}`
  for (let index = 1; index < points.length; index += 1) {
    const previous = points[index - 1]
    const current = points[index]
    const middle = (previous.x + current.x) / 2
    path += ` C ${middle.toFixed(2)} ${previous.y.toFixed(2)}, ${middle.toFixed(2)} ${current.y.toFixed(2)}, ${current.x.toFixed(2)} ${current.y.toFixed(2)}`
  }
  return path
}

function rangeNameOf(range: RangeKey): string {
  return range === '30' ? '近 30 天' : '近 7 天'
}

/** Token 用量：与运营管理端「注册用户数」同款的折线面积图。 */
function TokenTrendChart({ daily, range }: { daily: StatsDailyPoint[]; range: RangeKey }): React.JSX.Element {
  if (!daily.length) return <div className="sa-chart-empty">暂无 Token 用量记录</div>
  const width = 620
  const height = 226
  const paddingLeft = 42
  const paddingRight = 14
  const paddingTop = 18
  const paddingBottom = 30
  const plotWidth = width - paddingLeft - paddingRight
  const plotHeight = height - paddingTop - paddingBottom
  const bottomY = paddingTop + plotHeight
  const maxValue = Math.max(0, ...daily.map((day) => Number(day.totalTokens) || 0))
  const yMax = niceCeil(maxValue)
  const points = daily.map((day, index) => ({
    x: paddingLeft + (daily.length > 1 ? (index / (daily.length - 1)) * plotWidth : plotWidth / 2),
    y: paddingTop + plotHeight * (1 - Math.min(1, (Number(day.totalTokens) || 0) / yMax))
  }))
  const linePath = smoothPath(points)
  const areaPath = points.length
    ? `${linePath} L ${points[points.length - 1].x.toFixed(2)} ${bottomY} L ${points[0].x.toFixed(2)} ${bottomY} Z`
    : ''
  const ticks = [0, 1, 2, 3, 4].map((step) => (yMax * step) / 4)
  const showEvery = range === '30' ? 5 : 1
  const total = daily.reduce((sum, day) => sum + (Number(day.totalTokens) || 0), 0)
  const summary = daily.map((day) => `${day.label} ${formatNumber(day.totalTokens)}`).join('，')

  return (
    <svg
      className="sa-area"
      viewBox={`0 0 ${width} ${height}`}
      role="img"
      aria-label={`${rangeNameOf(range)} Token 用量折线面积图：合计 ${formatNumber(total)} tokens；${summary}`}
    >
      <defs>
        <linearGradient id="sa-token-area-fill" x1="0" y1="0" x2="0" y2="1">
          <stop offset="0%" className="sa-area-stop-top" />
          <stop offset="100%" className="sa-area-stop-bottom" />
        </linearGradient>
      </defs>
      {ticks.map((tick) => {
        const y = paddingTop + plotHeight * (1 - tick / yMax)
        return (
          <g key={String(tick)}>
            <line x1={paddingLeft} y1={y} x2={width - paddingRight} y2={y} className="sa-grid-line" />
            <text x={paddingLeft - 8} y={y + 3.5} textAnchor="end" className="sa-axis-label sa-y-label">
              {kTokens(tick)}
            </text>
          </g>
        )
      })}
      <line x1={paddingLeft} y1={bottomY} x2={width - paddingRight} y2={bottomY} className="sa-axis-line" />
      {areaPath ? <path d={areaPath} fill="url(#sa-token-area-fill)" /> : null}
      {linePath ? <path d={linePath} className="sa-area-line" /> : null}
      {daily.map((day, index) => {
        const point = points[index]
        const showLabel = index === 0 || index === daily.length - 1 || index % showEvery === 0
        return (
          <g key={day.date}>
            <circle cx={point.x} cy={point.y} r="3.7" className="sa-area-dot">
              <title>
                {`${day.date}：合计 ${formatNumber(day.totalTokens)} tokens（输入 ${formatNumber(day.promptTokens)} / 输出 ${formatNumber(day.completionTokens)}）· ${day.sessions} 个会话 · ${day.messages} 条消息`}
              </title>
            </circle>
            {showLabel ? (
              <text x={point.x} y={height - 9} textAnchor="middle" className="sa-axis-label sa-x-label">
                {day.label}
              </text>
            ) : null}
          </g>
        )
      })}
    </svg>
  )
}

/** 引擎会话分布：与运营管理端「用户留言」同款的环形图，图例可点击筛选会话。 */
function EngineDonut({
  rows,
  filter,
  onToggle
}: {
  rows: StatsAgentRow[]
  filter: AgentKey | null
  onToggle: (key: AgentKey) => void
}): React.JSX.Element {
  if (!rows.length) return <div className="sa-chart-empty">暂无引擎会话记录</div>
  const total = rows.reduce((sum, row) => sum + Math.max(0, Number(row.sessions) || 0), 0)
  let offset = 0
  const segments = rows.map((row, index) => {
    const count = Math.max(0, Number(row.sessions) || 0)
    const share = total > 0 ? (count / total) * 100 : 0
    const start = offset
    offset += share
    if (share <= 0) return null
    const gap = Math.min(1.3, share * 0.08)
    const length = Math.max(0.35, share - gap)
    const dimmed = !!filter && filter !== row.agentKey
    return (
      <circle
        key={row.agentKey}
        cx="100"
        cy="100"
        r="64"
        fill="none"
        strokeWidth="26"
        pathLength={100}
        strokeDasharray={`${length.toFixed(2)} ${(100 - length).toFixed(2)}`}
        strokeDashoffset={(-start).toFixed(2)}
        transform="rotate(-90 100 100)"
        style={{ stroke: CHART_COLORS[index % CHART_COLORS.length], opacity: dimmed ? 0.25 : 1 }}
      >
        <title>{`${resolveAgentManifest(row.agentKey).name}：${row.sessions} 个会话，${kTokens(row.totalTokens)} Token`}</title>
      </circle>
    )
  })

  return (
    <div className="sa-donut-layout">
      <div className="sa-donut-wrap">
        <svg
          className="sa-donut"
          viewBox="0 0 200 200"
          role="img"
          aria-label={`引擎会话分布环形图：${rows.map((row) => `${resolveAgentManifest(row.agentKey).name} ${row.sessions} 个会话`).join('，')}`}
        >
          <circle cx="100" cy="100" r="64" fill="none" className="sa-donut-track" strokeWidth="26" />
          {segments}
          <text x="100" y="97" textAnchor="middle" className="sa-donut-total">{formatNumber(total)}</text>
          <text x="100" y="117" textAnchor="middle" className="sa-donut-label">个会话</text>
        </svg>
      </div>
      <ul className="sa-legend" aria-label="引擎图例，可点击筛选最近会话">
        {rows.map((row, index) => {
          const agent = resolveAgentManifest(row.agentKey)
          const active = filter === row.agentKey
          return (
            <li key={row.agentKey}>
              <button
                type="button"
                className={`sa-engine-item ${active ? 'is-active' : ''}`}
                aria-pressed={active}
                title={`点击${active ? '取消' : ''}筛选 ${agent.name} 的最近会话`}
                onClick={() => onToggle(row.agentKey)}
              >
                <i style={{ backgroundColor: CHART_COLORS[index % CHART_COLORS.length] }} />
                <span className="sa-engine-name">{agent.name}</span>
                <b className="sa-engine-sessions">{row.sessions} 会话</b>
                <small>{kTokens(row.totalTokens)} Token</small>
              </button>
            </li>
          )
        })}
      </ul>
    </div>
  )
}

/** 模型 Token 排行：与运营管理端「产品下载」同款的横向条形图。 */
function ModelBars({ rows, totalTokens }: { rows: StatsModelRow[]; totalTokens: number }): React.JSX.Element {
  if (!rows.length) return <div className="sa-chart-empty">暂无模型用量记录</div>
  const maxValue = Math.max(1, ...rows.map((row) => Number(row.totalTokens) || 0))
  const denominator = Math.max(1, totalTokens)
  const summary = rows.map((row) => `${row.model} ${formatNumber(row.totalTokens)} tokens`).join('，')
  return (
    <div
      className="sa-bars"
      role="img"
      aria-label={`模型 Token 排行横向条形图：${summary}`}
    >
      {rows.map((row, index) => {
        const value = Math.max(0, Number(row.totalTokens) || 0)
        const width = value > 0 ? Math.max(3, (value / maxValue) * 100) : 0
        const share = Math.round((value / denominator) * 100)
        const color = CHART_COLORS[index % CHART_COLORS.length]
        return (
          <div className="sa-bar-item" key={row.model}>
            <div className="sa-bar-head">
              <span className="sa-bar-name">
                <em>{String(index + 1).padStart(2, '0')}</em>
                <span title={row.model}>{row.model}</span>
              </span>
              <span className="sa-bar-value">
                <b>{kTokens(value)}</b>
                <small>· {row.messages} 条 · {share}%</small>
              </span>
            </div>
            <div className="sa-bar-track">
              <span style={{ width: `${width}%`, backgroundColor: color }} />
            </div>
          </div>
        )
      })}
    </div>
  )
}

/** 会话活跃度：与运营管理端「产品维护」同款的半环仪表盘 + 消息构成覆盖条。 */
function ActivityGauge({ data }: { data: StatsOverview }): React.JSX.Element {
  const rate = data.sessions > 0 ? Math.min(100, Math.max(0, Math.round((data.activeSessions / data.sessions) * 100))) : 0
  const emptySessions = Math.max(0, data.sessions - data.activeSessions)
  const totalMessages = Math.max(0, data.totalMessages)
  const coverage = [
    { label: '用户消息', count: data.userMessages, total: totalMessages, color: 'var(--sa-indigo)' },
    { label: '助手消息', count: data.assistantMessages, total: totalMessages, color: 'var(--sa-coral)' },
    { label: '会话活跃率', count: data.activeSessions, total: data.sessions, color: 'var(--sa-teal)' }
  ]
  return (
    <div className="sa-activity">
      <div className="sa-gauge-wrap">
        <svg
          className="sa-gauge"
          viewBox="0 0 250 158"
          role="img"
          aria-label={`会话活跃度仪表盘：有消息会话占比 ${rate}%，${data.activeSessions} 个有消息会话，${emptySessions} 个空会话`}
        >
          <defs>
            <linearGradient id="sa-gauge-gradient" x1="0" y1="0" x2="1" y2="0">
              <stop offset="0%" style={{ stopColor: 'var(--sa-teal)' }} />
              <stop offset="100%" style={{ stopColor: 'var(--sa-gauge-end)' }} />
            </linearGradient>
          </defs>
          <path d="M 29 132 A 96 96 0 0 1 221 132" fill="none" className="sa-gauge-track" strokeWidth="18" strokeLinecap="round" />
          {rate > 0 ? (
            <path
              d="M 29 132 A 96 96 0 0 1 221 132"
              fill="none"
              stroke="url(#sa-gauge-gradient)"
              strokeWidth="18"
              strokeLinecap="round"
              pathLength={100}
              strokeDasharray={`${rate} ${Math.max(0, 100 - rate)}`}
            />
          ) : null}
          <text x="125" y="120" textAnchor="middle" className="sa-gauge-value">
            {rate}
            <tspan className="sa-gauge-percent">%</tspan>
          </text>
          <text x="125" y="144" textAnchor="middle" className="sa-gauge-label">有消息会话占比</text>
        </svg>
        <div className="sa-gauge-legend">
          <span><i style={{ backgroundColor: 'var(--sa-teal)' }} />有消息会话 <b>{data.activeSessions}</b></span>
          <span><i style={{ backgroundColor: 'var(--line-strong)' }} />空会话 <b>{emptySessions}</b></span>
        </div>
      </div>
      <div className="sa-coverage">
        <div className="sa-coverage-title">消息构成</div>
        {coverage.map((item) => {
          const denominator = item.total
          const percent = denominator > 0 ? Math.round((item.count / denominator) * 100) : 0
          return (
            <div className="sa-coverage-row" key={item.label}>
              <div>
                <span>{item.label}</span>
                <b>{formatNumber(item.count)} / {formatNumber(denominator)}</b>
                <small>{percent}%</small>
              </div>
              <div className="sa-coverage-track">
                <span style={{ width: `${percent}%`, backgroundColor: item.color }} />
              </div>
            </div>
          )
        })}
        <div className="sa-coverage-meta">
          <span>思考 <b>{formatNumber(data.thinkCount)}</b> 次</span>
          <span>工具调用 <b>{formatNumber(data.callCount)}</b> 次</span>
        </div>
      </div>
    </div>
  )
}

/** 每日消息量：与运营管理端「发布版本」同款的纵向柱状图（左侧区间概况 + 右侧日柱）。 */
function DailyMessageColumns({ daily, range }: { daily: StatsDailyPoint[]; range: RangeKey }): React.JSX.Element {
  if (!daily.length) return <div className="sa-chart-empty">暂无每日消息记录</div>
  const totalMessages = daily.reduce((sum, day) => sum + (Number(day.messages) || 0), 0)
  const totalSessions = daily.reduce((sum, day) => sum + (Number(day.sessions) || 0), 0)
  const maxMessages = Math.max(0, ...daily.map((day) => Number(day.messages) || 0))
  const peak = daily.reduce((best, day) => ((Number(day.messages) || 0) > (Number(best.messages) || 0) ? day : best), daily[0])
  const average = totalMessages / daily.length
  const dense = range === '30'
  const showEvery = dense ? 5 : 1
  const summary = daily.map((day) => `${day.label} ${day.messages} 条`).join('，')

  return (
    <div className="sa-daily-layout">
      <div className="sa-daily-facts">
        <div><span>区间消息合计</span><b>{formatNumber(totalMessages)}</b><small>条</small></div>
        <div><span>区间会话数</span><b>{formatNumber(totalSessions)}</b><small>个</small></div>
        <div><span>日均消息</span><b>{average >= 100 ? formatNumber(Math.round(average)) : average.toFixed(1)}</b><small>条</small></div>
        <div title={`峰值日期：${peak.date}`}><span>单日消息峰值</span><b>{formatNumber(peak.messages)}</b><small>条</small></div>
      </div>
      <div className="sa-daily-chart">
        <div
          className={`sa-columns ${dense ? 'is-dense' : ''}`}
          role="img"
          aria-label={`${rangeNameOf(range)}每日消息量柱状图：共 ${totalMessages} 条消息；${summary}`}
        >
          {daily.map((day, index) => {
            const messages = Math.max(0, Number(day.messages) || 0)
            const height = messages > 0 ? Math.max(4, (messages / Math.max(1, maxMessages)) * 100) : 0
            const showLabel = index === 0 || index === daily.length - 1 || index % showEvery === 0
            const showValue = !dense || showLabel
            const latest = index === daily.length - 1
            return (
              <div
                className={`sa-column ${latest ? 'is-latest' : ''} ${messages === 0 ? 'is-zero' : ''}`}
                key={day.date}
                title={`${day.date}：${messages} 条消息 · ${day.sessions} 个会话 · ${kTokens(day.totalTokens)} Token`}
              >
                <span className="sa-column-value">{showValue ? formatCompactCount(messages) : ''}</span>
                <div className="sa-column-track">
                  <span style={{ height: messages > 0 ? `${height}%` : '2px' }} />
                </div>
                <span className="sa-column-label">{showLabel ? day.label : ''}</span>
              </div>
            )
          })}
        </div>
        <div className="sa-column-caption">
          <span>{daily[0].date}</span>
          <i />
          <span>{daily[daily.length - 1].date}</span>
          <small>柱高 = 当日消息条数</small>
        </div>
      </div>
    </div>
  )
}

export function StatsPage({ onNavigate }: { onNavigate: (nav: 'chat') => void }): React.JSX.Element {
  const sessions = useSessionStore((s) => s.sessions)
  const user = useAuthStore((s) => s.user)
  const ownerLabel = user?.displayName || user?.username || '当前登录用户'
  const scopeHint = `仅统计当前登录账号「${ownerLabel}」的会话与消息，不包含其他账号或系统全局数据。`
  const customModels = useSettingsStore((s) => s.settings?.customModels || [])
  const [data, setData] = useState<StatsOverview | null>(null)
  const [range, setRange] = useState<RangeKey>('7')
  const [engineFilter, setEngineFilter] = useState<AgentKey | null>(null)
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState('')
  const [reloadKey, setReloadKey] = useState(0)

  const sig = useMemo(
    () => sessions.map((s) => `${s.id}:${s.lastMessageAt}:${s.title}`).join('|'),
    [sessions]
  )

  useEffect(() => {
    let cancelled = false
    setLoading(true)
    setError('')
    call<StatsOverview>(IPC.statsOverview, { days: Number(range) })
      .then((res) => {
        if (!cancelled) setData(res)
      })
      .catch((e) => {
        if (!cancelled) setError(e instanceof Error ? e.message : String(e))
      })
      .finally(() => {
        if (!cancelled) setLoading(false)
      })
    return () => {
      cancelled = true
    }
  }, [sig, range, reloadKey])

  const headActions = (
    <div className="sa-head-actions">
      <div className="segmented" aria-label="统计时间范围">
        <button type="button" className={range === '7' ? 'on' : ''} aria-pressed={range === '7'} onClick={() => setRange('7')}>
          <Icon name="stats" size={12} />近 7 天
        </button>
        <button type="button" className={range === '30' ? 'on' : ''} aria-pressed={range === '30'} onClick={() => setRange('30')}>
          近 30 天
        </button>
      </div>
      <button
        type="button"
        className="sa-refresh"
        disabled={loading}
        title="重新读取本机统计记录"
        onClick={() => setReloadKey((key) => key + 1)}
      >
        <Icon name="regen" size={12} className={loading ? 'sa-spin' : ''} />
        {loading ? '汇总中…' : '刷新统计'}
      </button>
    </div>
  )

  if (!data) {
    return (
      <main className="module stats-module sa-module">
        <ModuleHead
          kicker="工作台 / 统计"
          title="统计"
          sub={`使用概览 · Token 用量、引擎分布、模型排行、会话活跃度与每日消息量；${scopeHint}`}
          actions={headActions}
        />
        <div className="module-body sa-body">
          <div className="sa-stack">
            {error ? (
              <div className="sa-error" role="alert">
                <b>无法读取本地统计</b>
                <span>{error}</span>
              <small>{scopeHint} 修复后点击重试即可重新汇总。</small>
                <button type="button" className="sa-error-retry" onClick={() => setReloadKey((key) => key + 1)}>重新汇总</button>
              </div>
            ) : (
              <div className="sa-card"><div className="sa-loading">正在加载统计数据…</div></div>
            )}
          </div>
        </div>
      </main>
    )
  }

  const chartRange: RangeKey = data.daily.length > 7 ? '30' : '7'
  const dailyTotal = data.daily.reduce((sum, day) => sum + (Number(day.totalTokens) || 0), 0)
  const dailyMessages = data.daily.reduce((sum, day) => sum + (Number(day.messages) || 0), 0)
  const activeAgents = data.byAgent.filter((agent) => agent.sessions > 0).length
  const filterName = engineFilter ? resolveAgentManifest(engineFilter).name : ''
  const sessionsVisible = data.recentSessions.filter((row) => !engineFilter || row.agentKey === engineFilter).slice(0, 7)
  const models = data.byModel.slice(0, 5)
  const priceMap = new Map(customModels.map((cfg) => [cfg.modelId, cfg]))
  let totalCost = 0
  for (const row of data.byModel) {
    const cfg = priceMap.get(row.model)
    if (!cfg) continue
    totalCost += estimateCost(row.promptTokens, row.completionTokens, cfg.inputPricePerM || 0, cfg.outputPricePerM || 0)
  }

  const openSession = (id: string): void => {
    useSessionStore.getState().setActive(id)
    onNavigate('chat')
  }

  return (
    <main className="module stats-module sa-module">
      <ModuleHead
        kicker="工作台 / 统计"
        title="统计"
          sub={`使用概览 · Token 用量、引擎分布、模型排行、会话活跃度与每日消息量；${scopeHint}`}
        actions={headActions}
      />
      <div className="module-body sa-body">
        <div className="sa-stack">
          {error ? (
            <div className="sa-error" role="alert">
              <b>统计数据刷新失败，当前显示上一次汇总结果</b>
              <span>{error}</span>
              <button type="button" className="sa-error-retry" onClick={() => setReloadKey((key) => key + 1)}>重新汇总</button>
            </div>
          ) : null}

          <section className="sa-hero" aria-label="使用数据总览">
            <div>
              <div className="sa-kicker"><i />USAGE ANALYTICS · 使用数据总览</div>
              <h2>从每一次对话，看懂使用全貌。</h2>
          <p>{scopeHint} 按 Token 用量、引擎分布、模型排行、会话活跃度与每日消息量，一屏掌握使用情况。</p>
            </div>
            <div className="sa-metrics">
              <div><span>会话总数</span><b>{formatNumber(data.sessions)}</b><small>个</small></div>
              <div><span>消息总数</span><b>{formatNumber(data.totalMessages)}</b><small>条</small></div>
              <div><span>Token 总用量</span><b title={`${formatNumber(data.totalTokens)} tokens`}>{kTokens(data.totalTokens)}</b><small>Token</small></div>
              <div><span>活跃引擎</span><b>{formatNumber(activeAgents)}</b><small>个</small></div>
            </div>
          </section>

          <section className="sa-grid" aria-label="使用统计图表">
            <article className="sa-card sa-card-tokens">
              <header className="sa-card-head">
                <div className="sa-card-title">
                  <span className="sa-card-icon is-tokens"><Icon name="stats" size={18} /></span>
                  <div>
                    <h3>Token 用量趋势</h3>
                    <p>{rangeNameOf(chartRange)}每日 Token 消耗 · 折线面积图</p>
                  </div>
                </div>
                <div className="sa-card-total"><b>{kTokens(dailyTotal)}</b><span>区间 Token 合计</span></div>
              </header>
              <div className="sa-chart sa-chart-area"><TokenTrendChart daily={data.daily} range={chartRange} /></div>
              <footer className="sa-card-foot">
                <span>累计输入 <b>{kTokens(data.promptTokens)}</b> · 累计输出 <b>{kTokens(data.completionTokens)}</b></span>
                <span>调用 <b>{formatNumber(data.userMessages)}</b> 次 · 工具 <b>{formatNumber(data.callCount)}</b> 次</span>
                <span>全量预估成本 <b>{totalCost > 0 ? formatCost(totalCost) : '未配置单价'}</b></span>
              </footer>
            </article>

            <article className="sa-card sa-card-engines">
              <header className="sa-card-head">
                <div className="sa-card-title">
                  <span className="sa-card-icon is-engines"><Icon name="robot" size={18} /></span>
                  <div>
                    <h3>引擎会话分布</h3>
                    <p>各引擎会话数占比 · 环形图</p>
                  </div>
                </div>
                <div className="sa-card-total"><b>{formatNumber(activeAgents)}</b><span>个活跃引擎</span></div>
              </header>
              <div className="sa-chart sa-chart-donut">
                <EngineDonut
                  rows={data.byAgent}
                  filter={engineFilter}
                  onToggle={(key) => setEngineFilter((current) => (current === key ? null : key))}
                />
              </div>
              <footer className="sa-card-foot">
                <span>{filterName ? <>已筛选：<b>{filterName}</b></> : '点击引擎图例可筛选最近会话'}</span>
                {engineFilter ? (
                  <button type="button" className="sa-clear" onClick={() => setEngineFilter(null)}>
                    清除筛选 <Icon name="close" size={10} />
                  </button>
                ) : (
                  <span>共 <b>{data.byAgent.length}</b> 个引擎有记录 · 预置 {AGENT_KEYS.length} 个</span>
                )}
              </footer>
            </article>

            <article className="sa-card sa-card-models">
              <header className="sa-card-head">
                <div className="sa-card-title">
                  <span className="sa-card-icon is-models"><Icon name="cube" size={18} /></span>
                  <div>
                    <h3>模型 Token 排行</h3>
                    <p>按模型累计 Token 用量 · 横向条形图</p>
                  </div>
                </div>
                <div className="sa-card-total"><b>{formatNumber(data.byModel.length)}</b><span>个模型有记录</span></div>
              </header>
              <div className="sa-chart sa-chart-bars"><ModelBars rows={models} totalTokens={data.totalTokens} /></div>
              <footer className="sa-card-foot">
                <span>Top <b>{models.length}</b> · 按 Token 用量降序</span>
                <span>助手回复合计 <b>{formatNumber(data.assistantMessages)}</b> 条</span>
              </footer>
            </article>

            <article className="sa-card sa-card-activity">
              <header className="sa-card-head">
                <div className="sa-card-title">
                  <span className="sa-card-icon is-activity"><Icon name="chat" size={18} /></span>
                  <div>
                    <h3>会话活跃度</h3>
                    <p>有消息会话占比与消息构成 · 半环仪表盘</p>
                  </div>
                </div>
                <div className="sa-card-total"><b>{formatNumber(data.sessions)}</b><span>个本地会话</span></div>
              </header>
              <div className="sa-chart sa-chart-gauge"><ActivityGauge data={data} /></div>
              <footer className="sa-card-foot">
                <span>有消息会话 <b>{formatNumber(data.activeSessions)}</b> 个</span>
                <span>空会话 <b>{formatNumber(Math.max(0, data.sessions - data.activeSessions))}</b> 个</span>
                <span>助手消息 <b>{formatNumber(data.assistantMessages)}</b> 条</span>
              </footer>
            </article>

            <article className="sa-card sa-card-daily sa-card-full">
              <header className="sa-card-head">
                <div className="sa-card-title">
                  <span className="sa-card-icon is-daily"><Icon name="list" size={18} /></span>
                  <div>
                    <h3>每日消息量</h3>
                    <p>{rangeNameOf(chartRange)}每日消息条数 · 纵向柱状图</p>
                  </div>
                </div>
                <div className="sa-card-total"><b>{formatNumber(dailyMessages)}</b><span>区间消息合计</span></div>
              </header>
              <div className="sa-chart sa-chart-daily"><DailyMessageColumns daily={data.daily} range={chartRange} /></div>
              <footer className="sa-card-foot">
                <span>统计区间 <b>{data.daily[0]?.date || '—'} ~ {data.daily[data.daily.length - 1]?.date || '—'}</b></span>
                <span>每日消息包含用户与助手消息</span>
              </footer>
            </article>

            <article className="sa-card sa-card-sessions sa-card-full">
              <header className="sa-card-head">
                <div className="sa-card-title">
                  <span className="sa-card-icon is-sessions"><Icon name="folder" size={18} /></span>
                  <div>
                    <h3>最近会话明细</h3>
                    <p>按 Token 用量排序 · 点击会话可直接打开{filterName ? ` · 已筛选：${filterName}` : ''}</p>
                  </div>
                </div>
                <div className="sa-card-total"><b>{formatNumber(sessionsVisible.length)}</b><span>个会话显示中</span></div>
              </header>
              <div className="sa-session-list">
                {sessionsVisible.length === 0 && <div className="sa-empty">暂无符合条件的会话</div>}
                {sessionsVisible.map((row) => {
                  const agent = resolveAgentManifest(row.agentKey)
                  return (
                    <button
                      type="button"
                      key={row.id}
                      className="sa-session-row"
                      title={`打开会话：${row.title}`}
                      onClick={() => openSession(row.id)}
                    >
                      <AgentAvatar short={agent.short} gradient={agent.gradient} size={28} radius={8} />
                      <span className="sa-session-main">
                        <span className="sa-session-title">{row.title}</span>
                        <span className="sa-session-sub">{agent.name} · {row.model} · {row.messageCount} 条消息 · {formatDateTime(row.updatedAt)}</span>
                      </span>
                      <span className="sa-session-val"><b>{kTokens(row.totalTokens)}</b><small>Token</small></span>
                    </button>
                  )
                })}
              </div>
              <footer className="sa-card-foot">
                <span>按 Token 用量降序 · 最多显示最近会话中的 <b>7</b> 个</span>
                <span>{filterName ? `引擎筛选：${filterName}` : '全部引擎'}{loading ? ' · 正在刷新…' : ''}</span>
              </footer>
            </article>
          </section>

          <footer className="sa-footnote">
            <span>数据更新时间：{formatDateTime(data.generatedAt)}（本地时间）{loading ? ' · 正在刷新…' : ''}</span>
            <span>统计范围：本地会话与消息记录。Token 用量优先采用模型接口返回的 usage，缺失时按文本内容估算；成本按设置中的输入 / 输出单价估算。</span>
          </footer>
        </div>
      </div>
    </main>
  )
}
