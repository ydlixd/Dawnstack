import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import type { ReactNode } from 'react'
import type {
  ReleaseHistoryResult,
  ReleaseLogLine,
  ReleasePlatform,
  ReleaseRecord,
  ReleaseRemoteRecord,
  ReleaseRepoInfo,
  ReleaseScope
} from '@shared/types'
import { IPC } from '@shared/ipc'
import {
  DEFAULT_RELEASE_PLATFORMS,
  RELEASE_PLATFORM_KEYS,
  RELEASE_PLATFORM_LABELS,
  RELEASE_PRODUCT_CATALOG,
  RELEASE_SCOPE_LABELS,
  releasePlatformsText,
  releaseProductIdForRepo,
  releaseProductName,
  releaseScopeDescription
} from '@shared/release-stages'
import {
  buildReleaseHistoryRows,
  buildReleaseLogView,
  type ReleaseHistoryRow,
  type ReleaseLogGroup
} from '@shared/release-view'
import { call, on } from '../api'
import { useUiStore } from '../stores/ui.store'
import { ModuleHead } from '../components/ModuleHead'
import { Markdown } from '../components/Markdown'
import { Icon } from '../components/icons'
import '../release-v2.css'

const SCOPE_OPTIONS: ReleaseScope[] = ['both', 'full', 'incremental']
const STATUS_LABEL: Record<string, string> = {
  running: '发布中',
  paused: '已暂停',
  success: '成功',
  error: '失败',
  interrupted: '已中断',
  cancelled: '已取消'
}
const STEP_STATE_LABEL: Record<string, string> = {
  done: '已完成',
  active: '正在执行',
  paused: '已暂停',
  pending: '等待中',
  failed: '执行失败'
}
const TERMINAL_STATUSES = new Set(['success', 'error', 'interrupted', 'cancelled'])
const DEFAULT_TARGET_REPO = 'ydlixd/Dawnstack'
const ACTIVE_POLL_INTERVAL_MS = 3000

function fmtTime(value?: number): string {
  if (!value) return ''
  const d = new Date(value)
  const p = (n: number): string => String(n).padStart(2, '0')
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}`
}

function fmtClock(value?: number): string {
  if (!value) return '--:--:--'
  return fmtTime(value).slice(11)
}

function fmtSize(size?: number): string {
  if (!size) return ''
  if (size >= 1024 * 1024 * 1024) return `${(size / 1024 / 1024 / 1024).toFixed(2)} GB`
  if (size >= 1024 * 1024) return `${(size / 1024 / 1024).toFixed(1)} MB`
  if (size >= 1024) return `${(size / 1024).toFixed(1)} KB`
  return `${size} B`
}

function fmtDuration(startedAt: number, finishedAt?: number): string {
  const ms = Math.max(0, (finishedAt || Date.now()) - startedAt)
  const sec = Math.floor(ms / 1000)
  if (sec < 60) return `${sec} 秒`
  return `${Math.floor(sec / 60)} 分 ${String(sec % 60).padStart(2, '0')} 秒`
}

/** 毫秒耗时格式化为「X 分 YY 秒」/「X 小时 Y 分」。 */
function fmtSpan(ms?: number): string {
  if (!ms || ms <= 0) return ''
  const sec = Math.floor(ms / 1000)
  if (sec < 60) return `${sec} 秒`
  if (sec < 3600) return `${Math.floor(sec / 60)} 分 ${String(sec % 60).padStart(2, '0')} 秒`
  return `${Math.floor(sec / 3600)} 小时 ${String(Math.floor((sec % 3600) / 60)).padStart(2, '0')} 分`
}

function errText(e: unknown): string {
  return e instanceof Error ? e.message : String(e)
}

function rowStatusText(row: ReleaseHistoryRow): string {
  if (row.status === 'running') return `发布中 ${row.local?.progress ?? 0}%`
  return STATUS_LABEL[row.status] || row.status
}

function rowDurationText(row: ReleaseHistoryRow): string {
  if (row.local && (row.status === 'running' || row.status === 'paused')) return `已用时 ${fmtDuration(row.local.startedAt)}`
  if (row.durationMs) return fmtSpan(row.durationMs)
  if (row.local?.finishedAt) return fmtSpan(Math.max(0, row.local.finishedAt - row.local.startedAt))
  return ''
}

async function copyToClipboard(text: string): Promise<boolean> {
  try {
    if (navigator.clipboard && navigator.clipboard.writeText) {
      await navigator.clipboard.writeText(text)
      return true
    }
  } catch {
    // 使用下方兜底
  }
  const ta = document.createElement('textarea')
  ta.value = text
  ta.style.position = 'fixed'
  ta.style.opacity = '0'
  document.body.appendChild(ta)
  ta.select()
  try {
    return document.execCommand('copy')
  } catch {
    return false
  } finally {
    ta.remove()
  }
}

function PauseGlyph(): React.JSX.Element {
  return (
    <svg viewBox="0 0 24 24" width="13" height="13" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round">
      <path d="M9 5v14M15 5v14" />
    </svg>
  )
}

function LogLineView({ line }: { line: ReleaseLogLine }): React.JSX.Element {
  return (
    <div className={`relv2-log-line is-${line.level}`}>
      <time dateTime={new Date(line.at).toISOString()}>{fmtClock(line.at)}</time>
      <span className="relv2-log-level">{line.level.toUpperCase()}</span>
      <span className="relv2-log-text">{line.text}</span>
    </div>
  )
}

function StepStateIcon({ state }: { state: ReleaseLogGroup['state'] }): React.JSX.Element {
  if (state === 'active') return <span className="relv2-spinner" aria-hidden="true" />
  if (state === 'done') return <Icon name="check" size={13} />
  if (state === 'failed') return <Icon name="x" size={13} />
  return <Icon name="clock" size={13} />
}

function ReleaseRecordDetail({
  row,
  controlling,
  onCopyNotes,
  onOpenExternal,
  onRecheck
}: {
  row: ReleaseHistoryRow
  controlling: boolean
  onCopyNotes: (row: ReleaseHistoryRow) => void
  onOpenExternal: (url: string) => void
  onRecheck: (rec: ReleaseRecord) => void
}): React.JSX.Element {
  const meta: [string, ReactNode][] = [['发布时间', fmtTime(row.time)]]
  if (row.scope) meta.push(['发布范围', RELEASE_SCOPE_LABELS[row.scope]])
  if (row.local) {
    const productName = row.local.productName || releaseProductName(row.local.productId)
    if (productName) meta.push(['发布产品', productName])
    if (row.local.platforms?.length) meta.push(['发布平台', releasePlatformsText(row.local.platforms)])
    if (row.local.batchId) meta.push(['发布批次', row.local.batchId])
    if (row.local.productRepos?.length) {
      meta.push([
        '产品源码目录',
        <div className="relv2-record-repos" key="product-repos">
          {row.local.productRepos.map((item, idx) => (
            <div key={`${item.productId || 'product'}-${idx}`} title={item.repoDir}>
              <b>{releaseProductName(item.productId) || item.productId || '当前产品'}</b>
              <code>{item.repoDir}</code>
            </div>
          ))}
        </div>
      ])
    }
  }
  const duration = rowDurationText(row)
  if (duration) meta.push(['发布耗时', duration])
  meta.push([
    '发布状态',
    <span key="state" className={`relv2-meta-badge is-${row.status}`}>
      {rowStatusText(row)}
    </span>
  ])
  if (row.local?.commit) meta.push(['分支 / 提交', `${row.local.branch || 'main'} @ ${row.local.commit}`])
  if (row.local?.targetRepo || row.url) meta.push(['目标仓库', row.local?.targetRepo || DEFAULT_TARGET_REPO])

  const localIssue =
    row.local && row.local.status !== 'success' && row.local.status !== 'running' && row.local.status !== 'paused'
      ? row.local.error || row.local.message || ''
      : ''
  const canRecheck = row.local?.status === 'error' && !!row.local.afterPush

  return (
    <div className="relv2-rec-detail">
      <div className="relv2-rec-detail-inner">
        <div className="relv2-notes-card">
          <div className="relv2-notes-head">
            <span className="relv2-notes-title">
              <Icon name="file" size={12} />
              发布说明 · {row.tag}
            </span>
            <button
              type="button"
              className="relv2-notes-copy"
              disabled={!row.notes.trim()}
              onClick={() => onCopyNotes(row)}
            >
              <Icon name="copy" size={11} />
              复制说明
            </button>
          </div>
          {localIssue ? <div className="relv2-record-error">{localIssue}</div> : null}
          <div className="relv2-notes-body">
            {row.notes.trim() ? <Markdown content={row.notes} /> : <span className="relv2-notes-empty">该版本暂无发布说明</span>}
          </div>
        </div>
        <div className="relv2-detail-side">
          <div className="relv2-meta-card">
            <div className="relv2-meta-title">
              <Icon name="records" size={12} />
              发布信息
            </div>
            <dl className="relv2-meta-grid">
              {meta.map(([label, value]) => (
                <div key={label} className="relv2-meta-row">
                  <dt>{label}</dt>
                  <dd>{value}</dd>
                </div>
              ))}
            </dl>
          </div>
          <div className="relv2-meta-card">
            <div className="relv2-meta-title">
              <Icon name="layers" size={12} />
              发布资产
              <small>{row.assets.length} 项</small>
            </div>
            {row.assets.length > 0 ? (
              <div className="relv2-asset-list">
                {row.assets.map((asset) => (
                  <div key={asset.name} className="relv2-asset-row" title={asset.name}>
                    <Icon name="file" size={11} />
                    <span>{asset.name}</span>
                    <small>{fmtSize(asset.size)}</small>
                  </div>
                ))}
              </div>
            ) : (
              <div className="relv2-asset-empty">
                {row.local && (row.status === 'running' || row.status === 'paused')
                  ? '发布资产正在上传，完成后可查看'
                  : '暂无发布资产信息'}
              </div>
            )}
          </div>
          <div className="relv2-detail-actions">
            {canRecheck && row.local ? (
              <button type="button" className="relv2-btn relv2-btn-sm" disabled={controlling} onClick={() => onRecheck(row.local!)}>
                <Icon name="refresh" size={11} />
                重新检查发布结果
              </button>
            ) : null}
            {row.url ? (
              <button type="button" className="relv2-btn relv2-btn-sm" onClick={() => onOpenExternal(row.url!)}>
                <Icon name="external" size={11} />
                在发布服务查看
              </button>
            ) : null}
          </div>
        </div>
      </div>
    </div>
  )
}

export function ReleasePage(): React.JSX.Element {
  const toast = useUiStore((s) => s.toast)
  const [records, setRecords] = useState<ReleaseRecord[]>([])
  const [remote, setRemote] = useState<ReleaseRemoteRecord[]>([])
  const [remoteError, setRemoteError] = useState('')
  const [info, setInfo] = useState<ReleaseRepoInfo | null>(null)
  const [repoInput, setRepoInput] = useState('')
  const [version, setVersion] = useState('')
  const [scope, setScope] = useState<ReleaseScope>('both')
  // 产品多选：默认只选中当前仓库对应的产品；未识别到则保持空选择，要求用户显式选择（绝不默认全选）。
  const [products, setProducts] = useState<string[]>([])
  // 平台多选：默认全选（等价历史 Windows + macOS 行为）。
  const [platforms, setPlatforms] = useState<ReleasePlatform[]>(() => [...DEFAULT_RELEASE_PLATFORMS])
  // 用户手动改过产品选择后，不再随仓库变化自动改写选择。
  const productsTouchedRef = useRef(false)
  /**
   * 多工程源码目录：productId → 源码目录。
   * 仅在选中多个产品时生效；未填写则回退到产品登记表登记的默认仓库目录 / 主仓库目录。
   */
  const [productRepoDirs, setProductRepoDirs] = useState<Record<string, string>>({})
  const [notes, setNotes] = useState('')
  const [versionTouched, setVersionTouched] = useState(false)
  const [notesTouched, setNotesTouched] = useState(false)
  const [inspecting, setInspecting] = useState(false)
  const [starting, setStarting] = useState(false)
  const [controlling, setControlling] = useState(false)
  const [refreshing, setRefreshing] = useState(false)
  const [, bumpTick] = useState(0)
  const [expandedRecords, setExpandedRecords] = useState<Set<string>>(new Set())
  const [collapsedSteps, setCollapsedSteps] = useState<Set<string>>(new Set())
  const [followLogs, setFollowLogs] = useState(true)
  const logsRef = useRef<HTMLDivElement>(null)
  const terminalSeen = useRef<Set<string>>(new Set())
  const notesTouchedRef = useRef(false)
  const followLogsRef = useRef(true)
  const scrollGuardRef = useRef(false)

  const activeList = useMemo(() => records.filter((r) => r.status === 'running' || r.status === 'paused'), [records])
  const active = activeList.length > 0 ? activeList[0] : null
  const logView = useMemo(
    () => (active ? buildReleaseLogView(active.logs || [], { status: active.status, stage: active.stage, progress: active.progress }) : null),
    [active]
  )
  // 多产品/多平台下同一版本号会产生多条本机记录；按「产品 + 标签」拆分后再合并，避免互相覆盖或显示错乱。
  const rows = useMemo(() => {
    if (!records.some((r) => !!r.productId)) return buildReleaseHistoryRows(records, remote)
    const groups = new Map<string, ReleaseRecord[]>()
    for (const r of records) {
      const key = r.productId || '__legacy__'
      const list = groups.get(key)
      if (list) list.push(r)
      else groups.set(key, [r])
    }
    const localTags = new Set(records.map((r) => r.tag || `v${r.version}`))
    const remoteOnly = remote.filter((item) => !localTags.has(item.tag))
    const out: ReleaseHistoryRow[] = []
    for (const [productKey, list] of groups) {
      // 远端记录只合并进「无产品归属」分组，避免同一远端版本在每个产品下重复出现
      const built = buildReleaseHistoryRows(list, productKey === '__legacy__' ? remoteOnly : [])
      for (const row of built) out.push({ ...row, key: `${productKey}:${row.key}` })
    }
    if (!groups.has('__legacy__') && remoteOnly.length > 0) {
      for (const row of buildReleaseHistoryRows([], remoteOnly)) out.push({ ...row, key: `__remote__:${row.key}` })
    }
    return out.sort((a, b) => b.time - a.time)
  }, [records, remote])

  const applyInfo = useCallback(
    (next: ReleaseRepoInfo, resetInputs: boolean) => {
      setInfo(next)
      setRepoInput(next.repoDir)
      // 仓库变化时默认只选中该仓库对应的产品；未识别则清空（要求显式选择，绝不默认全选）。
      if (!productsTouchedRef.current) {
        const matched = releaseProductIdForRepo(next.repoDir)
        setProducts(matched ? [matched] : [])
      }
      if (resetInputs) {
        setVersion(next.suggestedVersion)
        setVersionTouched(false)
        setNotes(next.existingNotes || next.suggestedNotes || '')
        setNotesTouched(false)
      } else {
        setVersion((cur) => cur || next.suggestedVersion)
        setNotes((cur) => (notesTouchedRef.current || cur.trim() ? cur : next.existingNotes || next.suggestedNotes || ''))
      }
    },
    []
  )
  useEffect(() => {
    notesTouchedRef.current = notesTouched
  }, [notesTouched])

  const loadRemote = useCallback(
    async (force = false, quiet = false) => {
      try {
        if (force) setRefreshing(true)
        const h = await call<ReleaseHistoryResult>(IPC.releaseHistory, { force })
        setRecords((prev) => {
          const map = new Map<string, ReleaseRecord>()
          for (const r of h.records) map.set(r.id, r)
          for (const r of prev) if (!map.has(r.id)) map.set(r.id, r)
          return [...map.values()].sort((a, b) => b.startedAt - a.startedAt).slice(0, 40)
        })
        setRemote(h.remote)
        setRemoteError(h.remoteError || '')
      } catch (e) {
        if (!quiet) toast(`读取发布记录失败：${errText(e)}`)
      } finally {
        if (force) setRefreshing(false)
      }
    },
    [toast]
  )

  const inspectRepo = useCallback(
    async (dir?: string, ver?: string, resetInputs = false): Promise<void> => {
      try {
        setInspecting(true)
        const next = await call<ReleaseRepoInfo>(IPC.releaseInspect, {
          repoDir: dir ?? repoInput,
          version: ver ?? undefined
        })
        applyInfo(next, resetInputs)
      } catch (e) {
        toast(`识别 Git 仓库失败：${errText(e)}`)
      } finally {
        setInspecting(false)
      }
    },
    [applyInfo, repoInput, toast]
  )

  useEffect(() => {
    let disposed = false
    const off = on<ReleaseRecord>(IPC.evtReleaseProgress, (rec) => {
      if (disposed) return
      setRecords((prev) => [rec, ...prev.filter((x) => x.id !== rec.id)].sort((a, b) => b.startedAt - a.startedAt))
      if (TERMINAL_STATUSES.has(rec.status) && !terminalSeen.current.has(rec.id)) {
        terminalSeen.current.add(rec.id)
        // 多产品批次会产生多条记录，提示里带上所属产品，避免分不清是哪一条
        const who = rec.productName || releaseProductName(rec.productId)
        const label = who ? `${who} v${rec.version}` : `v${rec.version}`
        if (rec.status === 'success') toast(`${label} 发布成功`)
        else if (rec.status === 'cancelled') toast(`${label} 发布已取消`)
        else toast(`${label} ${rec.status === 'error' ? '发布失败' : '发布已中断'}：${rec.error || rec.message}`)
        if (rec.status === 'success') {
          setInfo(null)
          void (async () => {
            await inspectRepo(repoInput, undefined, true)
            await loadRemote(true, true)
          })()
        }
      }
    })
    void (async () => {
      await loadRemote(false, true)
      try {
        const h = await call<ReleaseHistoryResult>(IPC.releaseHistory)
        if (disposed) return
        setRecords((prev) => {
          const map = new Map<string, ReleaseRecord>()
          for (const r of h.records) map.set(r.id, r)
          for (const r of prev) map.set(r.id, r)
          return [...map.values()].sort((a, b) => b.startedAt - a.startedAt)
        })
        const next = await call<ReleaseRepoInfo>(IPC.releaseInspect, { repoDir: h.repoDir || undefined })
        if (!disposed) applyInfo(next, true)
      } catch (e) {
        if (!disposed) toast(`读取发布仓库失败：${errText(e)}`)
      }
    })()
    return () => {
      disposed = true
      off()
    }
    // 只在进入页面时初始化；后续交互由用户触发刷新
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])

  useEffect(() => {
    if (!active) return
    const timer = window.setInterval(() => bumpTick((x) => x + 1), 1000)
    return () => window.clearInterval(timer)
  }, [active?.id])

  // 活动任务的兜底轮询：即使漏收一次 IPC 终端事件，也会从发布服务状态回读并收敛到最终状态。
  useEffect(() => {
    if (!active) return
    const timer = window.setInterval(() => void loadRemote(false, true), ACTIVE_POLL_INTERVAL_MS)
    return () => window.clearInterval(timer)
  }, [active?.id, loadRemote])

  useEffect(() => {
    setFollowLogs(true)
    followLogsRef.current = true
    setCollapsedSteps(new Set())
  }, [active?.id])

  useEffect(() => {
    followLogsRef.current = followLogs
  }, [followLogs])

  useEffect(() => {
    const el = logsRef.current
    if (!el || !active || !followLogs) return
    scrollGuardRef.current = true
    el.scrollTop = el.scrollHeight
    const timer = window.setTimeout(() => {
      scrollGuardRef.current = false
    }, 120)
    return () => {
      window.clearTimeout(timer)
      scrollGuardRef.current = false
    }
  }, [active?.id, active?.logs?.length, followLogs])

  const pickRepo = async (): Promise<void> => {
    try {
      const dir = await call<string | null>(IPC.dialogPickDirectory, { title: '选择 Dawnstack Git 仓库目录' })
      if (!dir) return
      setRepoInput(dir)
      await inspectRepo(dir, undefined, true)
    } catch (e) {
      toast(errText(e))
    }
  }

  /** 多产品发布：为某个产品单独选择工程源码目录。 */
  const pickProductRepo = async (productId: string): Promise<void> => {
    try {
      const cur = productRepoDirs[productId] || repoInput || undefined
      const dir = await call<string | null>(IPC.dialogPickDirectory, {
        title: '选择该产品的工程源码目录',
        defaultPath: cur
      })
      if (!dir) return
      setProductRepoDirs((prev) => ({ ...prev, [productId]: dir }))
    } catch (e) {
      toast(errText(e))
    }
  }

  /** 清除某个产品的独立源码目录，回退到产品登记表登记目录 / 主仓库目录。 */
  const clearProductRepo = (productId: string): void => {
    setProductRepoDirs((prev) => {
      if (!(productId in prev)) return prev
      const next = { ...prev }
      delete next[productId]
      return next
    })
  }

  /** 一次打开系统多选目录对话框：按已选产品顺序批量绑定，用户仍可逐行修改。 */
  const pickProductRepoDirs = async (): Promise<void> => {
    if (products.length <= 1) return
    try {
      const dirs = await call<string[]>(IPC.dialogPickDirectories, {
        title: `选择工程源码目录（已选 ${products.length} 个产品，可一次多选）`,
        defaultPath: repoInput || undefined
      })
      if (!dirs || dirs.length === 0) return
      if (dirs.length !== products.length) {
        toast(`一次选择了 ${dirs.length} 个目录，但已选 ${products.length} 个产品；请选择相同数量的目录，或逐行指定`)
        return
      }
      const next: Record<string, string> = { ...productRepoDirs }
      products.forEach((id, idx) => {
        next[id] = dirs[idx]
      })
      setProductRepoDirs(next)
      toast(`已为 ${products.length} 个产品分别绑定工程源码目录`)
    } catch (e) {
      toast(errText(e))
    }
  }

  /** 当前多产品发布实际生效的「产品 → 源码目录」映射（仅多产品时非空）。 */
  const resolveProductRepos = useCallback((): Array<{ productId: string; repoDir: string }> => {
    if (products.length <= 1) return []
    const out: Array<{ productId: string; repoDir: string }> = []
    const seen = new Set<string>()
    for (const id of products) {
      const option = RELEASE_PRODUCT_CATALOG.find((item) => item.id === id)
      const dir = (productRepoDirs[id] || option?.repoDir || repoInput || '').trim()
      if (!dir) continue
      const key = `${id}\u0000${dir}`
      if (seen.has(key)) continue
      seen.add(key)
      out.push({ productId: id, repoDir: dir })
    }
    return out
  }, [products, productRepoDirs, repoInput])

  const refreshVersionNotes = async (): Promise<void> => {
    if (!info?.isGit) return
    await inspectRepo(repoInput, version.trim() || undefined, false)
  }

  /** 产品多选切换：至少保留一项，取消最后一项时 toast 拦截并保持原选择。 */
  const toggleProduct = (id: string): void => {
    productsTouchedRef.current = true
    setProducts((prev) => {
      if (prev.includes(id)) {
        if (prev.length <= 1) {
          toast('至少需要选择一个要发布的产品')
          return prev
        }
        return prev.filter((x) => x !== id)
      }
      return RELEASE_PRODUCT_CATALOG.filter((item) => item.id === id || prev.includes(item.id)).map((item) => item.id)
    })
  }

  /** 平台多选切换：至少保留一项，取消最后一项时 toast 拦截并保持原选择。 */
  const togglePlatform = (key: ReleasePlatform): void => {
    setPlatforms((prev) => {
      if (prev.includes(key)) {
        if (prev.length <= 1) {
          toast('至少需要选择一个要发布的平台')
          return prev
        }
        return prev.filter((x) => x !== key)
      }
      return RELEASE_PLATFORM_KEYS.filter((item) => item === key || prev.includes(item))
    })
  }

  const startRelease = async (): Promise<void> => {
    if (starting || active) return
    if (!info?.isGit) {
      toast('请先选择 Git 仓库目录')
      return
    }
    if (info.problems.length > 0) {
      toast(`发布前检查未通过：${info.problems[0]}`)
      return
    }
    if (!version.trim()) {
      toast('请填写要发布的版本号')
      return
    }
    if (products.length === 0) {
      toast('请至少选择一个要发布的产品')
      return
    }
    if (platforms.length === 0) {
      toast('请至少选择一个要发布的平台')
      return
    }
    setStarting(true)
    try {
      const productRepos = resolveProductRepos()
      const repoDirs = Array.from(new Set(productRepos.map((item) => item.repoDir)))
      const rec = await call<ReleaseRecord>(IPC.releaseStart, {
        repoDir: repoInput,
        version: version.trim(),
        scope,
        notes: notes.trim() || undefined,
        source: 'page',
        products,
        platforms,
        // 多产品发布时才附带多目录字段；单产品保持与历史 payload 完全一致
        ...(productRepos.length > 0 ? { repoDirs, productRepos } : {}),
        stopOnError: true
      })
      terminalSeen.current.delete(rec.id)
      setExpandedRecords(new Set())
      setRecords((prev) => [rec, ...prev.filter((x) => x.id !== rec.id)])
      toast(`已开始发布 v${rec.version}，正在实时跟踪进展`)
    } catch (e) {
      toast(`启动发布失败：${errText(e)}`)
    } finally {
      setStarting(false)
    }
  }

  const controlRelease = async (action: 'pause' | 'resume' | 'cancel'): Promise<void> => {
    if (!active || controlling) return
    if (action === 'cancel') {
      const hint = active.afterPush
        ? '标签已推送，取消只会停止本机等待，远端构建可能继续。确定取消发布吗？'
        : `确定取消 v${active.version} 的发布任务吗？`
      if (!window.confirm(hint)) return
    }
    setControlling(true)
    try {
      const channel = action === 'pause' ? IPC.releasePause : action === 'resume' ? IPC.releaseResume : IPC.releaseCancel
      const res = await call<{ ok: boolean; message?: string }>(channel, { id: active.id })
      if (!res.ok) toast(res.message || '操作失败')
      else toast(action === 'pause' ? '发布已暂停' : action === 'resume' ? '继续发布' : '发布已取消')
      await loadRemote(false, true)
    } catch (e) {
      toast(`操作发布任务失败：${errText(e)}`)
    } finally {
      setControlling(false)
    }
  }

  const recheckRelease = async (rec: ReleaseRecord): Promise<void> => {
    if (controlling) return
    setControlling(true)
    try {
      const res = await call<{ ok: boolean; message?: string }>(IPC.releaseResume, { id: rec.id })
      if (!res.ok) toast(res.message || '无法重新检查发布结果')
      else toast('正在重新检查发布结果…')
      await loadRemote(false, true)
    } catch (e) {
      toast(`重新检查发布结果失败：${errText(e)}`)
    } finally {
      setControlling(false)
    }
  }

  const toggleRecord = (key: string): void => {
    setExpandedRecords((prev) => {
      const next = new Set(prev)
      if (next.has(key)) next.delete(key)
      else next.add(key)
      return next
    })
  }

  const toggleStep = (key: string): void => {
    setCollapsedSteps((prev) => {
      const next = new Set(prev)
      if (next.has(key)) next.delete(key)
      else next.add(key)
      return next
    })
  }

  const collapsibleSteps = logView ? logView.groups.filter((g) => g.lines.length > 0).map((g) => g.key) : []
  const allStepsCollapsed = collapsibleSteps.length > 0 && collapsibleSteps.every((key) => collapsedSteps.has(key))
  const toggleAllSteps = (): void => {
    if (allStepsCollapsed) setCollapsedSteps(new Set())
    else setCollapsedSteps(new Set(collapsibleSteps))
  }

  const scrollLogsToLatest = (): void => {
    const el = logsRef.current
    if (!el) return
    scrollGuardRef.current = true
    el.scrollTop = el.scrollHeight
    window.setTimeout(() => {
      scrollGuardRef.current = false
    }, 120)
  }

  const jumpToLatest = (): void => {
    followLogsRef.current = true
    setFollowLogs(true)
    window.requestAnimationFrame(scrollLogsToLatest)
  }

  const toggleFollowLogs = (): void => {
    const next = !followLogs
    followLogsRef.current = next
    setFollowLogs(next)
    if (next) window.requestAnimationFrame(scrollLogsToLatest)
  }

  const onLogsScroll = (): void => {
    if (scrollGuardRef.current) return
    const el = logsRef.current
    if (!el || !followLogsRef.current) return
    const atBottom = el.scrollHeight - el.scrollTop - el.clientHeight <= 32
    if (!atBottom) {
      followLogsRef.current = false
      setFollowLogs(false)
    }
  }

  const copyLogs = async (): Promise<void> => {
    if (!active || !active.logs.length) {
      toast('暂无日志可复制')
      return
    }
    const text = active.logs.map((line) => `${fmtClock(line.at)} ${line.level.toUpperCase()} ${line.text}`).join('\n')
    const ok = await copyToClipboard(text)
    toast(ok ? '实时日志已复制' : '复制失败，请手动选择日志')
  }

  const copyNotes = async (row: ReleaseHistoryRow): Promise<void> => {
    if (!row.notes.trim()) {
      toast('该版本暂无发布说明')
      return
    }
    const ok = await copyToClipboard(row.notes)
    toast(ok ? '发布说明已复制' : '复制失败，请手动选择发布说明')
  }

  const openExternal = async (url: string): Promise<void> => {
    try {
      await call(IPC.appOpenExternal, { url })
    } catch (e) {
      toast(`打开链接失败：${errText(e)}`)
    }
  }

  // 多产品/多平台下同一批次会有多条记录，这里按「活跃任务数」聚合展示，避免只反映单一任务。
  const countText = active
    ? activeList.length > 1
      ? `${activeList.length} 个发布任务进行中 · 最新 v${active.version} ${active.status === 'paused' ? '已暂停' : '发布中'} · ${active.progress}%`
      : `v${active.version} ${active.status === 'paused' ? '已暂停' : '发布中'} · ${active.progress}%`
    : remote.length > 0
      ? `最新 ${remote[0].tag} 已发布`
      : '等待发布'

  return (
    <main className="module rel-module">
      <ModuleHead
        kicker="工作台 / 发布"
        title="发布版本"
        sub="从 Git 仓库一键发布到更新服务：自动准备版本与发布说明、提交推送标签、由流水线构建并按范围上传资产。"
        actions={
          <span className={`relv2-count-badge ${active ? 'is-live' : 'is-idle'}`}>
            <i />
            {countText}
          </span>
        }
      />
      <div className="module-body relv2-body">
        <div className="relv2-stack">
          {active ? (
            <section className={`relv2-card relv2-workbench ${active.status === 'paused' ? 'is-paused' : ''}`} aria-label="发版信息与实时进度">
              <div className="relv2-wb-head">
                <div className="relv2-wb-title">
                  <span className="relv2-live-pill">
                    <i />
                    LIVE
                  </span>
                  <h2>
                    v{active.version} <span className="relv2-wb-scope">· {RELEASE_SCOPE_LABELS[active.scope]}</span>
                  </h2>
                  <span className={`relv2-status-pill is-${active.status}`}>
                    <i />
                    {STATUS_LABEL[active.status] || active.status}
                  </span>
                </div>
                <div className="relv2-wb-right">
                  <span className="relv2-pct">
                    {active.progress}
                    <small>%</small>
                  </span>
                  <button
                    type="button"
                    className="relv2-btn"
                    disabled={controlling}
                    onClick={() => void controlRelease(active.status === 'paused' ? 'resume' : 'pause')}
                  >
                    {active.status === 'paused' ? <Icon name="play" size={13} /> : <PauseGlyph />}
                    {active.status === 'paused' ? '继续发布' : '暂停发布'}
                  </button>
                  <button type="button" className="relv2-btn relv2-btn-danger" disabled={controlling} onClick={() => void controlRelease('cancel')}>
                    <Icon name="x" size={13} />
                    取消发布
                  </button>
                </div>
              </div>
              <div
                className="relv2-progress"
                role="progressbar"
                aria-label={`发布进度 ${active.progress}%`}
                aria-valuemin={0}
                aria-valuemax={100}
                aria-valuenow={active.progress}
              >
                <i style={{ width: `${Math.max(2, Math.min(100, active.progress))}%` }} />
              </div>
              <div className="relv2-wb-now">
                <div className="relv2-wb-msg">
                  <i />
                  {active.message}
                </div>
                <span className="relv2-wb-elapsed">
                  已用时 <b>{fmtDuration(active.startedAt)}</b>
                </span>
              </div>
              <div className="relv2-wb-params">
                <div className="relv2-param relv2-param-grow">
                  <span className="relv2-param-label">Git 仓库</span>
                  <div className="relv2-param-val relv2-mono" title={active.repoDir}>
                    <span className="relv2-ell">{active.repoDir}</span>
                  </div>
                </div>
                <div className="relv2-param">
                  <span className="relv2-param-label">发布版本</span>
                  <div className="relv2-param-val relv2-mono">v{active.version}</div>
                </div>
                <div className="relv2-param">
                  <span className="relv2-param-label">发布范围</span>
                  <div className="relv2-param-val">
                    {RELEASE_SCOPE_LABELS[active.scope]}
                    <span className="relv2-param-sub">{active.scope === 'both' ? '全量 + 增量' : active.scope === 'full' ? '全量' : '增量'}</span>
                  </div>
                </div>
                <div className="relv2-param">
                  <span className="relv2-param-label">分支 / 提交</span>
                  <div className="relv2-param-val relv2-mono">
                    {active.branch || 'main'} {active.commit ? <span className="relv2-param-sub">@{active.commit}</span> : null}
                  </div>
                </div>
                <div className="relv2-param">
                  <span className="relv2-param-label">目标仓库</span>
                  <div className="relv2-param-val relv2-mono">{active.targetRepo}</div>
                </div>
                <div className="relv2-param">
                  <span className="relv2-param-label">发布产品</span>
                  <div className="relv2-param-val">{active.productName || releaseProductName(active.productId) || '当前仓库产品'}</div>
                </div>
                <div className="relv2-param">
                  <span className="relv2-param-label">发布平台</span>
                  <div className="relv2-param-val">{releasePlatformsText(active.platforms)}</div>
                </div>
                <div className="relv2-param">
                  <span className="relv2-param-label">流水线</span>
                  <div className="relv2-param-val">
                    <span className="relv2-tag-mini">
                      <i />
                      release
                    </span>
                  </div>
                </div>
              </div>
            </section>
          ) : (
            <section className="relv2-card relv2-form" aria-label="发版信息与操作">
              <div className="relv2-form-head">
                <div>
                  <h2>从 Git 仓库发布</h2>
                  <p>自动读取仓库当前版本、生成下一个版本与发布说明；提交并推送标签后由发布服务构建上传。</p>
                </div>
                <button
                  type="button"
                  className="relv2-btn relv2-btn-soft"
                  disabled={inspecting}
                  onClick={() => void inspectRepo(repoInput, undefined, false)}
                >
                  <Icon name="refresh" size={12} />
                  {inspecting ? '识别中…' : '重新识别仓库'}
                </button>
              </div>
              <div className="relv2-form-repo">
                <label className="relv2-field-label" htmlFor="relv2-repo-input">
                  Git 仓库目录
                </label>
                <div className="relv2-inline-row">
                  <input
                    id="relv2-repo-input"
                    className="relv2-input relv2-mono relv2-input-repo"
                    value={repoInput}
                    placeholder="例如 C:\projects\my-app（留空使用上次仓库或当前目录）"
                    onChange={(e) => setRepoInput(e.target.value)}
                    onKeyDown={(e) => {
                      if (e.key === 'Enter') void inspectRepo(repoInput, undefined, true)
                    }}
                    disabled={inspecting}
                  />
                  <button type="button" className="relv2-btn" disabled={inspecting} onClick={() => void pickRepo()}>
                    <Icon name="folder" size={13} />
                    选择目录
                  </button>
                  <button type="button" className="relv2-btn relv2-btn-soft" disabled={inspecting} onClick={() => void inspectRepo(repoInput, undefined, true)}>
                    识别仓库
                  </button>
                </div>
                {info?.isGit ? (
                  <div className="relv2-repo-chips">
                    <span className="relv2-repo-chip">{info.branch}</span>
                    <span className="relv2-repo-chip">HEAD {info.headShort}</span>
                    <span className="relv2-repo-chip">package.json v{info.packageVersion}</span>
                    <span className="relv2-repo-chip">最新标签 {info.latestTag || '无'}</span>
                    <span className="relv2-repo-chip">目标 {info.targetRepo}</span>
                    {info.dirtyCount > 0 ? <span className="relv2-repo-chip is-warn">未提交改动 {info.dirtyCount}</span> : null}
                  </div>
                ) : null}
                {info?.problems.length ? (
                  <div className="relv2-problems">
                    {info.problems.map((problem) => (
                      <div key={problem}>• {problem}</div>
                    ))}
                  </div>
                ) : null}
                {info?.runnerHint ? <div className="relv2-hint">{info.runnerHint}</div> : null}
              </div>
              <div className="relv2-form-grid">
                <div>
                  <label className="relv2-field-label" htmlFor="relv2-version-input">
                    发布版本号
                  </label>
                  <input
                    id="relv2-version-input"
                    className="relv2-input relv2-mono"
                    value={version}
                    placeholder={info?.suggestedVersion || '例如 1.3.10'}
                    onChange={(e) => {
                      setVersion(e.target.value)
                      setVersionTouched(true)
                    }}
                    onBlur={() => {
                      if (versionTouched) void refreshVersionNotes()
                    }}
                    disabled={inspecting}
                  />
                  <div className="relv2-version-hint">
                    推荐 v{info?.suggestedVersion || '—'}（根据 package.json 与已有标签计算）；修改后离开输入框会读取已有说明。
                  </div>
                </div>
                <div>
                  <div className="relv2-field-label">发布范围</div>
                  <div className="relv2-scope-pills" role="group" aria-label="发布范围">
                    {SCOPE_OPTIONS.map((option) => (
                      <button
                        key={option}
                        type="button"
                        className={`relv2-scope-pill ${scope === option ? 'is-on' : ''}`}
                        aria-pressed={scope === option}
                        disabled={inspecting}
                        onClick={() => setScope(option)}
                      >
                        <i>{scope === option ? '✓' : ''}</i>
                        {RELEASE_SCOPE_LABELS[option]}
                      </button>
                    ))}
                  </div>
                  <div className="relv2-scope-hint">{releaseScopeDescription(scope, platforms)}</div>
                </div>
                <div>
                  <div className="relv2-field-label">发布产品（可多选，一起发布）</div>
                  <div className="relv2-scope-pills" role="group" aria-label="发布产品">
                    {RELEASE_PRODUCT_CATALOG.map((item) => (
                      <button
                        key={item.id}
                        type="button"
                        className={`relv2-scope-pill ${products.includes(item.id) ? 'is-on' : ''}`}
                        aria-pressed={products.includes(item.id)}
                        disabled={inspecting}
                        title={item.repoDir || item.id}
                        onClick={() => toggleProduct(item.id)}
                      >
                        <i>{products.includes(item.id) ? '✓' : ''}</i>
                        {item.name}
                      </button>
                    ))}
                  </div>
                  <div className="relv2-scope-hint">
                    选项来自公开版内置产品登记表；默认只选中当前仓库对应的产品，至少选择一项，可多选后一起发布。
                  </div>
                  {products.length > 1 ? (
                    <div className="relv2-multirepo" role="group" aria-label="多产品工程源码目录">
                      <div className="relv2-multirepo-head">
                        <div className="relv2-scope-hint">
                          已选 {products.length} 个产品：可一次多选与产品数量相同的目录按顺序绑定，也可逐行选择和修改；未指定时回退到产品登记目录或上方 Git 仓库目录。
                        </div>
                        <button
                          type="button"
                          className="relv2-btn relv2-multirepo-pick"
                          disabled={inspecting}
                          title={`一次选择 ${products.length} 个工程源码目录`}
                          onClick={() => void pickProductRepoDirs()}
                        >
                          <Icon name="folder" size={13} />
                          多选目录
                        </button>
                      </div>
                      {products.map((id) => {
                        const option = RELEASE_PRODUCT_CATALOG.find((item) => item.id === id)
                        const value = productRepoDirs[id] ?? ''
                        const effective = (value || option?.repoDir || repoInput || '').trim()
                        return (
                          <div className="relv2-multirepo-row" key={id}>
                            <span className="relv2-multirepo-name" title={id}>
                              {option?.name || id}
                            </span>
                            <input
                              className="relv2-input relv2-mono relv2-multirepo-input"
                              type="text"
                              aria-label={`${option?.name || id} 的工程源码目录`}
                              value={value}
                              placeholder={option?.repoDir || '默认使用上方 Git 仓库目录'}
                              onChange={(e) => setProductRepoDirs((prev) => ({ ...prev, [id]: e.target.value }))}
                              disabled={inspecting}
                            />
                            <button
                              type="button"
                              className="relv2-btn"
                              disabled={inspecting}
                              title="选择该产品的工程源码目录"
                              onClick={() => void pickProductRepo(id)}
                            >
                              <Icon name="folder" size={13} />
                              选择
                            </button>
                            <button
                              type="button"
                              className="relv2-btn relv2-btn-soft"
                              disabled={inspecting || (!value && !option?.repoDir)}
                              title="清除该产品的独立源码目录"
                              onClick={() => clearProductRepo(id)}
                            >
                              清除
                            </button>
                            <span className="relv2-multirepo-path" title={effective}>
                              {effective || '未指定'}
                            </span>
                          </div>
                        )
                      })}
                    </div>
                  ) : null}
                </div>
                <div>
                  <div className="relv2-field-label">发布平台（作用于全量安装包，可多选）</div>
                  <div className="relv2-scope-pills" role="group" aria-label="发布平台">
                    {RELEASE_PLATFORM_KEYS.map((key) => (
                      <button
                        key={key}
                        type="button"
                        className={`relv2-scope-pill ${platforms.includes(key) ? 'is-on' : ''}`}
                        aria-pressed={platforms.includes(key)}
                        disabled={inspecting}
                        onClick={() => togglePlatform(key)}
                      >
                        <i>{platforms.includes(key) ? '✓' : ''}</i>
                        {RELEASE_PLATFORM_LABELS[key]}
                      </button>
                    ))}
                  </div>
                  <div className="relv2-scope-hint">
                    平台筛选作用于 Dawnstack 全量/增量安装包；标注为原生发布驱动的产品会构建其全部平台（暂不能只选部分平台）。至少选择一项。
                  </div>
                </div>
                <div className="relv2-notes-field">
                  <label className="relv2-field-label" htmlFor="relv2-notes-input">
                    发布说明
                    <small>写入 docs/release-notes，并作为更新说明展示</small>
                  </label>
                  <textarea
                    id="relv2-notes-input"
                    className="relv2-input relv2-textarea"
                    rows={3}
                    value={notes}
                    placeholder="发布说明：修复、优化、升级说明、验证页与下载页地址"
                    onChange={(e) => {
                      setNotes(e.target.value)
                      setNotesTouched(true)
                    }}
                    disabled={inspecting}
                  />
                </div>
              </div>
              <div className="relv2-form-actions">
                <div className="relv2-flow-hint">
                  执行流程：<b>检查仓库 → 准备版本 / 说明 → 提交并推送标签 → CI 构建打包 → 上传发布资产 → 校验结果</b>
                </div>
                <button
                  type="button"
                  className="relv2-btn relv2-btn-primary relv2-publish-btn"
                  disabled={!info?.isGit || starting || inspecting}
                  onClick={() => void startRelease()}
                >
                  <Icon name="sendPlus" size={14} />
                  {starting ? '正在启动…' : `发布 v${version || '新版本'}`}
                </button>
              </div>
            </section>
          )}

          <section className="relv2-card relv2-log-card" aria-label="实时执行日志">
            <div className="relv2-log-head">
              <div className="relv2-log-head-left">
                <span className="relv2-log-title">实时执行日志</span>
                {active ? (
                  <span className={`relv2-live-chip ${active.status === 'paused' ? 'is-paused' : ''}`}>
                    <i />
                    {active.status === 'paused' ? '发布已暂停' : '实时接收中'}
                  </span>
                ) : (
                  <span className="relv2-idle-chip">等待新任务</span>
                )}
                {active ? (
                  <span className="relv2-log-context">
                    v{active.version} · {RELEASE_SCOPE_LABELS[active.scope]}
                  </span>
                ) : null}
              </div>
              {active && logView ? (
                <div className="relv2-log-tools">
                  <span className="relv2-switch-label">
                    自动滚动
                    <button
                      type="button"
                      role="switch"
                      aria-checked={followLogs}
                      aria-label="自动跟随最新日志"
                      className={`relv2-switch ${followLogs ? 'is-on' : ''}`}
                      onClick={toggleFollowLogs}
                    >
                      <i />
                    </button>
                  </span>
                  <button type="button" className="relv2-tool-btn" onClick={toggleAllSteps}>
                    {allStepsCollapsed ? '展开全部步骤' : '收起全部步骤'}
                  </button>
                  <button type="button" className="relv2-tool-btn" disabled={!active.logs.length} onClick={() => void copyLogs()}>
                    <Icon name="copy" size={12} />
                    复制日志
                  </button>
                </div>
              ) : null}
            </div>
            {active && logView ? (
              <div className="relv2-console-wrap">
                <div className="relv2-console-bar">
                  <div>
                    <Icon name="terminal" size={12} />
                    release-service / v{active.version}
                  </div>
                  <div>
                    后台原始日志 <b>{active.logs.length} 条</b>
                  </div>
                </div>
                <div className="relv2-console" ref={logsRef} tabIndex={0} onScroll={onLogsScroll} aria-label="后台实时日志">
                  {logView.preamble.length > 0 ? (
                    <div className="relv2-log-preamble">
                      {logView.preamble.map((line, index) => (
                        <LogLineView key={`${line.at}-${index}`} line={line} />
                      ))}
                    </div>
                  ) : null}
                  {logView.groups.map((group) => {
                    const collapsed = collapsedSteps.has(group.key)
                    return (
                      <div key={group.key} className={`relv2-step-group is-${group.state} ${collapsed ? 'is-collapsed' : ''}`}>
                        <button type="button" className="relv2-step-head" aria-expanded={!collapsed} onClick={() => toggleStep(group.key)}>
                          <span className="relv2-step-chev">
                            <Icon name="chevronDown" size={11} />
                          </span>
                          <span className="relv2-step-state">
                            <StepStateIcon state={group.state} />
                          </span>
                          <span className="relv2-step-name">{group.label}</span>
                          <span className="relv2-step-rule" />
                          <span className="relv2-step-label">{STEP_STATE_LABEL[group.state] || group.state}</span>
                        </button>
                        {!collapsed && (group.lines.length > 0 || group.state === 'pending' || group.state === 'active' || group.state === 'paused') ? (
                          <div className="relv2-step-lines">
                            {group.lines.map((line, index) => (
                              <LogLineView key={`${line.at}-${index}`} line={line} />
                            ))}
                            {group.lines.length === 0 ? (
                              <div className="relv2-log-waiting">
                                {group.state === 'pending' ? '等待上一步完成后自动开始…' : group.state === 'paused' ? '任务已暂停，点击继续发布后恢复执行' : '正在执行…'}
                              </div>
                            ) : null}
                          </div>
                        ) : null}
                      </div>
                    )
                  })}
                </div>
                <div className="relv2-console-foot">
                  <span>日志由发布服务实时推送 · 仅保留最近 240 条</span>
                  <span className="relv2-cf-right">
                    {followLogs ? '已自动跟随最新' : '已暂停自动滚动'}
                    <button type="button" className="relv2-jump" onClick={jumpToLatest}>
                      ↓ 回到底部
                    </button>
                  </span>
                </div>
              </div>
            ) : (
              <div className="relv2-console-empty">
                <div className="relv2-empty-icon">
                  <Icon name="terminal" size={20} />
                </div>
                <b>暂无正在执行的发布任务</b>
                <span>发起发布后，这里会实时显示每一步的后台日志输出</span>
              </div>
            )}
          </section>

          <section className="relv2-card relv2-records" aria-label="发版记录">
            <div className="relv2-records-head">
              <div className="relv2-records-title">
                <span className="relv2-records-icon">
                  <Icon name="records" size={14} />
                </span>
                <h3>发版记录</h3>
                <span className="relv2-records-count">{rows.length} 个版本</span>
                <span className="relv2-records-sub">每次发版的发布说明与制品 · 点击任意一条查看详情</span>
              </div>
              <div className="relv2-records-tools">
                <span className="relv2-records-hint">按发布时间倒序</span>
                <button type="button" className="relv2-tool-btn" disabled={refreshing} onClick={() => void loadRemote(true)}>
                  <Icon name="refresh" size={12} />
                  {refreshing ? '刷新中…' : '刷新记录'}
                </button>
              </div>
            </div>
            {remoteError ? <div className="relv2-remote-error">{remoteError}</div> : null}
            {rows.length === 0 ? (
              <div className="relv2-records-empty">{remoteError ? '暂时无法读取发布记录，正在使用本机缓存。' : '暂无发布记录。'}</div>
            ) : (
              <div className="relv2-record-list">
                {rows.map((row) => {
                  const open = expandedRecords.has(row.key)
                  const duration = rowDurationText(row)
                  return (
                    <div key={row.key} className={`relv2-record ${open ? 'is-open' : ''}`} data-version={row.tag}>
                      <button type="button" className="relv2-rec-row" aria-expanded={open} onClick={() => toggleRecord(row.key)}>
                        <span className="relv2-rec-chev">
                          <Icon name="chevronRight" size={13} />
                        </span>
                        <span className="relv2-rec-ver">{row.tag}</span>
                        <span className="relv2-rec-state">
                          <span className={`relv2-rec-status is-${row.status}`}>
                            <i />
                            {rowStatusText(row)}
                          </span>
                        </span>
                        <span className="relv2-rec-scope">{row.scope ? RELEASE_SCOPE_LABELS[row.scope] : '—'}</span>
                        <span className="relv2-rec-scope" title="本条记录所属产品">
                          {row.local?.productName || releaseProductName(row.local?.productId) || '—'}
                        </span>
                        <span className="relv2-rec-scope" title="本条记录所选平台">
                          {row.local ? releasePlatformsText(row.local.platforms) : '—'}
                        </span>
                        <span className="relv2-rec-note">
                          <b>发布说明</b>
                          {row.preview}
                        </span>
                        <span className="relv2-rec-date">{fmtTime(row.time)}</span>
                        <span className="relv2-rec-dur">{duration}</span>
                        <span className="relv2-rec-more">{open ? '收起' : '详情'}</span>
                      </button>
                      {open ? (
                        <ReleaseRecordDetail
                          row={row}
                          controlling={controlling}
                          onCopyNotes={(r) => void copyNotes(r)}
                          onOpenExternal={(url) => void openExternal(url)}
                          onRecheck={(rec) => void recheckRelease(rec)}
                        />
                      ) : null}
                    </div>
                  )
                })}
              </div>
            )}
          </section>
        </div>
      </div>
    </main>
  )
}
