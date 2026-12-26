import type { ReleasePlatform, ReleaseScope } from './types'
import { BUILTIN_RELEASE_PRODUCTS } from './release-products'

/** 发布服务实际写入日志的阶段名；界面按同一份名称做步骤分组与展示。 */
export const RELEASE_STAGE_LABELS: Record<string, string> = {
  prepare: '检查仓库',
  version: '准备版本',
  notes: '生成发布说明',
  commit: '提交发布准备',
  push: '推送主分支与标签',
  ci: 'CI 构建与打包',
  publish: '上传发布资产',
  verify: '校验发布结果',
  done: '发布完成',
  failed: '发布失败'
}

/** 正常流水线中会依次出现的阶段（不含终态 done / failed）。 */
export const RELEASE_PIPELINE_STAGES = ['prepare', 'version', 'notes', 'commit', 'push', 'ci', 'publish', 'verify'] as const

export const RELEASE_SCOPE_LABELS: Record<ReleaseScope, string> = {
  both: '全部发布',
  full: '仅全量',
  incremental: '仅增量'
}

/** 发布平台展示名。 */
export const RELEASE_PLATFORM_LABELS: Record<ReleasePlatform, string> = {
  windows: 'Windows x64',
  macos: 'macOS aarch64'
}

/** 平台选项顺序。 */
export const RELEASE_PLATFORM_KEYS: ReleasePlatform[] = ['windows', 'macos']

/** 未显式选择平台时的默认值：等价于历史「Windows + macOS」行为。 */
export const DEFAULT_RELEASE_PLATFORMS: ReleasePlatform[] = ['windows', 'macos']

/** 归一化平台选择：过滤非法项、去重；为空时回退到全平台。 */
export function normalizeReleasePlatforms(input?: readonly string[] | null): ReleasePlatform[] {
  const out: ReleasePlatform[] = []
  for (const raw of Array.isArray(input) ? input : []) {
    const key = String(raw ?? '').trim().toLowerCase()
    if (key !== 'windows' && key !== 'macos') continue
    if (!out.includes(key)) out.push(key)
  }
  if (out.length === 0) return [...DEFAULT_RELEASE_PLATFORMS]
  return RELEASE_PLATFORM_KEYS.filter((key) => out.includes(key))
}

/** 所选平台的展示文案，例如「Windows x64 + macOS aarch64」。 */
export function releasePlatformsText(platforms?: readonly string[] | null): string {
  return normalizeReleasePlatforms(platforms)
    .map((key) => RELEASE_PLATFORM_LABELS[key])
    .join(' + ')
}

/**
 * 按所选平台动态生成发布范围说明。
 * 平台选择作用于全量安装包；scope 为 incremental 时平台仍被保留（增量按所选平台逐个生成）。
 */
export function releaseScopeDescription(scope: ReleaseScope, platforms?: readonly string[] | null): string {
  const text = releasePlatformsText(platforms)
  if (scope === 'full') return `发布 ${text} 完整安装包，适合新装或手动升级（平台选择作用于全量安装包）`
  if (scope === 'incremental') return `发布 ${text} 各自的增量补丁与更新清单（平台选择保留并作用于全量安装包，增量不丢弃所选平台）`
  return `${text} 全量安装包，以及所选平台各自的增量更新包（平台选择作用于全量安装包）`
}

/** 兼容旧调用方的默认平台说明；新代码请用 releaseScopeDescription(scope, platforms)。 */
export const RELEASE_SCOPE_DESCRIPTIONS: Record<ReleaseScope, string> = {
  both: releaseScopeDescription('both', DEFAULT_RELEASE_PLATFORMS),
  full: releaseScopeDescription('full', DEFAULT_RELEASE_PLATFORMS),
  incremental: releaseScopeDescription('incremental', DEFAULT_RELEASE_PLATFORMS)
}

/** 发布服务日志和通知里的范围描述（保持与历史日志兼容）。 */
export const RELEASE_SCOPE_LOG_LABELS: Record<ReleaseScope, string> = {
  full: '全量安装包',
  incremental: '增量更新包',
  both: '全量安装包 + 增量更新包'
}

// ---------------- 发布产品登记表（公开版内置，可在发布服务中注入覆盖） ----------------

export interface ReleaseProductOption {
  /** 产品 id */
  id: string
  /** 产品展示名 */
  name: string
  /** 该产品对应的 Git 仓库目录，用于按当前仓库推断默认选中项 */
  repoDir: string
  /** 该产品产物名前缀，与 repoDir 一起判定登记项是否重复 */
  assetPrefix: string
}

/**
 * 产品多选选项：公开版只内置 Dawnstack。同仓库 + 同资产前缀的重复条目按首次出现去重。
 */
export const RELEASE_PRODUCT_CATALOG: ReleaseProductOption[] = (() => {
  const items = BUILTIN_RELEASE_PRODUCTS
    .filter((item) => typeof item?.id === 'string' && item.id.trim().length > 0)
    .map((item) => ({
      id: String(item.id),
      name: item.name && item.name.trim() ? item.name.trim() : String(item.id),
      repoDir: item.repoDir || '',
      assetPrefix: item.assetPrefix || ''
    }))
  const seen = new Set<string>()
  return items.filter((item) => {
    const repo = normalizeRepoDir(item.repoDir)
    if (!repo) return true
    const key = `${repo}|${item.assetPrefix.trim().toLowerCase()}`
    if (seen.has(key)) return false
    seen.add(key)
    return true
  })
})()

export const RELEASE_PRODUCT_IDS: string[] = RELEASE_PRODUCT_CATALOG.map((item) => item.id)

/** 归一化产品选择：只保留登记表内的 id、去重、保持登记表顺序；不做默认全选。 */
export function normalizeReleaseProducts(input?: readonly string[] | null): string[] {
  const picked = new Set((Array.isArray(input) ? input : []).map((raw) => String(raw ?? '').trim()).filter(Boolean))
  return RELEASE_PRODUCT_IDS.filter((id) => picked.has(id))
}

export function releaseProductName(id?: string): string {
  const found = RELEASE_PRODUCT_CATALOG.find((item) => item.id === id)
  return found ? found.name : String(id || '')
}

/** 产品 id 列表的展示文案；空列表返回空字符串。 */
export function releaseProductsText(ids?: readonly string[] | null): string {
  return normalizeReleaseProducts(ids).map((id) => releaseProductName(id)).join(' + ')
}

function normalizeRepoDir(value?: string): string {
  return String(value || '')
    .replace(/\\/g, '/')
    .replace(/\/+$/, '')
    .trim()
    .toLowerCase()
}

/**
 * 根据 Git 仓库目录推断默认选中的产品：命中登记表则只选中该产品，
 * 未命中返回 null（调用方应保持空选择，要求用户显式选择，绝不默认全选）。
 */
export function releaseProductIdForRepo(repoDir?: string): string | null {
  const dir = normalizeRepoDir(repoDir)
  if (!dir) return null
  const exact = RELEASE_PRODUCT_CATALOG.find((item) => normalizeRepoDir(item.repoDir) === dir)
  if (exact) return exact.id
  // 兼容仓库子目录/别名路径：取路径段最长的匹配项
  let best: { id: string; length: number } | null = null
  for (const item of RELEASE_PRODUCT_CATALOG) {
    const candidate = normalizeRepoDir(item.repoDir)
    if (!candidate) continue
    if (dir.startsWith(`${candidate}/`) || candidate.startsWith(`${dir}/`)) {
      if (!best || candidate.length > best.length) best = { id: item.id, length: candidate.length }
    }
  }
  return best ? best.id : null
}
