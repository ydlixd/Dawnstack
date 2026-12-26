/** 可选的安装包来源校验清单与展示模型。公开源码构建默认不启用、不阻断登录。 */

export const PROVENANCE_SCHEMA = 1
export const PROVENANCE_PRODUCT = 'Dawnstack'
export const PROVENANCE_ISSUER = 'dawnstack-official'
export const PROVENANCE_KEY_ID = 'xs-provenance-184ffd8b'
export const PROVENANCE_FILE = 'provenance.json'
export const PROVENANCE_SIG_FILE = 'provenance.json.sig'

/**
 * 可选的验证页地址；默认留空。部署者可通过 DAWNSTACK_VERIFY_BASE 指向自己的验证服务。
 */
export const DEFAULT_VERIFY_BASE = ''

/** 来源校验失败时的统一提示；登录界面与主进程校验共用。 */
export const INVALID_PROVENANCE_LOGIN_MESSAGE = '安装包校验异常，已禁止登录。请从项目发布页重新下载安装包。'

export interface ProvenanceLoginBlock {
  code: 'PROVENANCE_INVALID'
  message: string
}

/**
 * 仅在显式启用安装包来源校验且校验失败时阻断登录；公开源码构建默认未启用校验。
 * auth_expires 仅作清单信息展示，不再作为商业授权门禁。
 */
export function provenanceLoginBlock(
  info: Pick<ProvenanceInfo, 'status' | 'expired' | 'authExpires'>
): ProvenanceLoginBlock | null {
  if (info.status === 'invalid') return { code: 'PROVENANCE_INVALID', message: INVALID_PROVENANCE_LOGIN_MESSAGE }
  return null
}

export interface ProvenanceManifest {
  schema: number
  product: string
  version: string
  build_id: string
  build_date: string
  channel: string
  code: string
  pkg_sha256: string
  issuer: string
  /** 授权失效日期（YYYY-MM-DD，含当日），失效后无法登录 */
  auth_expires: string
}

export interface ProvenanceSignature {
  alg: string
  keyId: string
  value: string
}

export type ProvenanceStatus = 'valid' | 'invalid' | 'dev'

export interface ProvenanceInfo {
  status: ProvenanceStatus
  /** 面向用户的验证结论，例如「签名校验通过（本地验签）」 */
  message: string
  code: string
  product: string
  version: string
  buildId: string
  buildDate: string
  channel: string
  channelLabel: string
  issuer: string
  pkgSha256: string
  verifyUrl: string
  installedVersion: string
  /** 授权失效日期（YYYY-MM-DD） */
  authExpires: string
  /** 是否已超过授权失效日期 */
  expired: boolean
  /** 签名有效且未过期 */
  authorized: boolean
  /** 校验失败时的内部原因，用于排查，不替代 message */
  reason?: string
}

export function provenanceChannelLabel(channel: string): string {
  const value = String(channel || '').trim().toLowerCase()
  if (value === 'official') return '项目发布'
  if (value === 'github') return 'GitHub Releases'
  if (value === 'cdn') return 'CDN 分发'
  if (value.startsWith('partner-')) return '合作渠道'
  return value ? value : '未知渠道'
}

export function isAcceptedProvenanceIssuer(issuer: string): boolean {
  const value = String(issuer || '').trim()
  // 兼容历史带后缀的签发方标识（dawnstack-official-*），不再绑定任何个人标识。
  return value === PROVENANCE_ISSUER || value.startsWith(`${PROVENANCE_ISSUER}-`)
}

/** 本地日期字符串 YYYY-MM-DD（用于与授权失效日期比较） */
export function localDateString(date: Date = new Date()): string {
  const y = date.getFullYear()
  const m = String(date.getMonth() + 1).padStart(2, '0')
  const d = String(date.getDate()).padStart(2, '0')
  return `${y}-${m}-${d}`
}

/** 授权失效日期为含当日的最后有效日；超过该日期即失效 */
export function isAuthorizationExpired(expiresAt: string, now: Date = new Date()): boolean {
  const value = String(expiresAt || '').trim()
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) return false
  return localDateString(now) > value
}

export function buildVerifyUrl(code: string, base: string = DEFAULT_VERIFY_BASE): string {
  const raw = String(base || DEFAULT_VERIFY_BASE).trim()
  if (!raw) return ''
  let url: URL
  try {
    url = new URL(raw)
  } catch {
    return ''
  }
  if (code) url.searchParams.set('code', code)
  return url.toString()
}
