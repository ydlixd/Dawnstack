import type {
  ReleaseArtifactSummary,
  ReleaseLogLine,
  ReleaseRecord,
  ReleaseRecordStatus,
  ReleaseRemoteRecord,
  ReleaseScope
} from './types'
import { RELEASE_PIPELINE_STAGES, RELEASE_STAGE_LABELS } from './release-stages'

export type ReleaseLogGroupState = 'done' | 'active' | 'paused' | 'pending' | 'failed'

export interface ReleaseLogGroup {
  key: string
  label: string
  state: ReleaseLogGroupState
  lines: ReleaseLogLine[]
}

export interface ReleaseLogView {
  preamble: ReleaseLogLine[]
  groups: ReleaseLogGroup[]
}

type StageViewInput = Pick<ReleaseRecord, 'status' | 'stage' | 'progress'>

/** 日志文本所属阶段。后台阶段行首为「阶段名：」，其余行依据已知文案归入对应输出。 */
function stageFromLine(text: string): string | null {
  const line = String(text || '').trimStart()
  if (!line || /^开始发布\s/.test(line)) return null
  for (const key of RELEASE_PIPELINE_STAGES) {
    const label = RELEASE_STAGE_LABELS[key]
    if (line.startsWith(`${label}：`) || line.startsWith(`${label}:`)) return key
  }
  if (/^发布记录已创建，正在上传资产/.test(line)) return 'publish'
  if (
    /^发布资产已上传，正在核对摘要/.test(line) ||
    /^SHA256SUMS\.txt /.test(line) ||
    /^发布资产已齐全/.test(line) ||
    /^未检测到 macOS 发布资产/.test(line) ||
    /^未能下载 SHA256SUMS\.txt/.test(line) ||
    /^发布资产 .+ 的 SHA-256/.test(line)
  ) {
    return 'verify'
  }
  if (/发布完成$/.test(line)) return 'done'
  return null
}

function stageIndexFromProgress(progress: number): number {
  if (progress >= 100) return RELEASE_PIPELINE_STAGES.length
  if (progress >= 90) return RELEASE_PIPELINE_STAGES.indexOf('verify')
  if (progress >= 80) return RELEASE_PIPELINE_STAGES.indexOf('publish')
  if (progress >= 50) return RELEASE_PIPELINE_STAGES.indexOf('ci')
  if (progress >= 42) return RELEASE_PIPELINE_STAGES.indexOf('push')
  if (progress >= 32) return RELEASE_PIPELINE_STAGES.indexOf('commit')
  if (progress >= 24) return RELEASE_PIPELINE_STAGES.indexOf('notes')
  if (progress >= 16) return RELEASE_PIPELINE_STAGES.indexOf('version')
  return RELEASE_PIPELINE_STAGES.indexOf('prepare')
}

/**
 * 将后台原始日志组织成可折叠的步骤组：
 * - 阶段行（「检查仓库：…」等）切换当前步骤；
 * - 同一阶段的补充输出 / 警告留在该阶段，不丢失；
 * - 阶段状态来自真实 record.stage + status，pending 步骤也会展示，便于看出当前进度。
 */
export function buildReleaseLogView(logs: ReleaseLogLine[], record: StageViewInput): ReleaseLogView {
  const preamble: ReleaseLogLine[] = []
  const buckets = new Map<string, ReleaseLogLine[]>(RELEASE_PIPELINE_STAGES.map((key) => [key, []]))
  let current: string | null = null
  for (const line of logs || []) {
    const detected = stageFromLine(line.text)
    if (detected) current = detected
    if (!current) {
      preamble.push(line)
      continue
    }
    // 「发布完成」是流水线尾部的总结日志；面板只展示到校验发布结果，并入校验阶段。
    const key = current === 'done' ? 'verify' : current
    const bucket = buckets.get(key)
    if (bucket) bucket.push(line)
    else preamble.push(line)
  }

  const success = record.status === 'success' || record.stage === 'done'
  const failed = record.status === 'error' || record.status === 'interrupted' || record.status === 'cancelled' || record.stage === 'failed'
  const explicitIndex = RELEASE_PIPELINE_STAGES.indexOf(record.stage as (typeof RELEASE_PIPELINE_STAGES)[number])
  const activeIndex = explicitIndex >= 0 ? explicitIndex : Math.min(stageIndexFromProgress(record.progress), RELEASE_PIPELINE_STAGES.length - 1)
  let lastWithLines = -1
  RELEASE_PIPELINE_STAGES.forEach((key, index) => {
    if ((buckets.get(key) || []).length > 0) lastWithLines = index
  })

  const groups: ReleaseLogGroup[] = RELEASE_PIPELINE_STAGES.map((key, index) => {
    let state: ReleaseLogGroupState
    if (success) state = 'done'
    else if (failed) {
      const failureAt = Math.max(lastWithLines, activeIndex)
      state = index < failureAt ? 'done' : index === failureAt ? 'failed' : 'pending'
    } else if (index < activeIndex) state = 'done'
    else if (index === activeIndex) state = record.status === 'paused' ? 'paused' : 'active'
    else state = 'pending'
    return { key, label: RELEASE_STAGE_LABELS[key] || key, state, lines: buckets.get(key) || [] }
  })
  return { preamble, groups }
}

export interface ReleaseHistoryRow {
  key: string
  tag: string
  version: string
  title: string
  status: ReleaseRecordStatus
  scope?: ReleaseScope
  /** 用于行内展示：本地任务优先用开始时间，仅远端记录用发布时间。 */
  time: number
  durationMs?: number
  notes: string
  preview: string
  assets: ReleaseArtifactSummary[]
  url?: string
  local?: ReleaseRecord
  remote?: ReleaseRemoteRecord
}

const ACTIVE_STATUSES: ReleaseRecordStatus[] = ['running', 'paused']

function stampOfDate(value?: string): number {
  const ms = Date.parse(String(value || ''))
  return Number.isFinite(ms) ? ms : 0
}

/** 从发布说明中提取折叠行的一句摘要。 */
export function releaseNotePreview(notes: string, maxLength = 110): string {
  const lines = String(notes || '')
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean)
  const headingOnly = /^(更新内容|新增|修复|优化|升级说明|更新说明|features?|fixes?)$/i
  const title = lines.find((line) => !/^[-*]\s+/.test(line) && !headingOnly.test(line))
  const bullet = lines.find((line) => /^[-*]\s+\S/.test(line))
  const cleanBullet = bullet ? bullet.replace(/^[-*]\s+/, '').replace(/[*_`]/g, '') : ''
  const text = title && cleanBullet ? `${title} · ${cleanBullet}` : cleanBullet || title || '暂无发布说明'
  return text.length > maxLength ? `${text.slice(0, maxLength - 1)}…` : text
}

/**
 * 合并本机发布任务与发布服务历史，按标签去重：
 * - 有本机任务时以其状态为准（运行中 / 失败 / 取消等不会因远端已有标签而误报成功）；
 * - 本机日志里记录的完整产物优先，缺失时回退远端列表的资产；
 * - 本地尚无记录的历史版本仍以远端记录展示。
 */
export function buildReleaseHistoryRows(records: ReleaseRecord[], remote: ReleaseRemoteRecord[]): ReleaseHistoryRow[] {
  const localByTag = new Map<string, ReleaseRecord>()
  for (const record of [...records].sort((a, b) => b.startedAt - a.startedAt)) {
    const tag = record.tag || `v${record.version}`
    const existing = localByTag.get(tag)
    if (!existing) {
      localByTag.set(tag, record)
      continue
    }
    // 同一标签出现多条本机记录时，优先运行中的那条；否则保留最新记录。
    if (ACTIVE_STATUSES.includes(record.status) && !ACTIVE_STATUSES.includes(existing.status)) localByTag.set(tag, record)
  }
  const remoteByTag = new Map(remote.map((item) => [item.tag, item]))
  const tags = new Set<string>([...remoteByTag.keys(), ...localByTag.keys()])
  const rows: ReleaseHistoryRow[] = []
  for (const tag of tags) {
    const local = localByTag.get(tag)
    const rem = remoteByTag.get(tag)
    const version = rem?.version || local?.version || tag.replace(/^v/i, '')
    const status: ReleaseRecordStatus = local?.status || 'success'
    const notes = (ACTIVE_STATUSES.includes(status) ? local?.releaseNotes : undefined) || rem?.notes || local?.releaseNotes || ''
    const durationMs = ACTIVE_STATUSES.includes(status)
      ? undefined
      : rem?.durationMs || (local?.finishedAt ? Math.max(0, local.finishedAt - local.startedAt) : undefined)
    rows.push({
      key: tag,
      tag,
      version,
      title: rem?.name || `Dawnstack v${version}`,
      status,
      scope: local?.scope,
      time: local?.startedAt || stampOfDate(rem?.publishedAt),
      durationMs,
      notes,
      preview: releaseNotePreview(notes),
      assets: local?.artifacts?.length ? local.artifacts : rem?.assets || [],
      url: rem?.url || local?.releaseUrl,
      local,
      remote: rem
    })
  }
  return rows.sort((a, b) => b.time - a.time)
}
