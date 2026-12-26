import crypto from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import {
  DEFAULT_VERIFY_BASE,
  PROVENANCE_FILE,
  PROVENANCE_KEY_ID,
  PROVENANCE_PRODUCT,
  PROVENANCE_SCHEMA,
  PROVENANCE_SIG_FILE,
  buildVerifyUrl,
  isAcceptedProvenanceIssuer,
  isAuthorizationExpired,
  provenanceChannelLabel,
  type ProvenanceInfo,
  type ProvenanceManifest,
  type ProvenanceSignature
} from '@shared/provenance'

/** 可选的 Ed25519 验签公钥（仅在显式启用安装包来源校验时使用；可通过 options.publicKeyPem 覆盖）。 */
const PROVENANCE_PUBLIC_KEY = `-----BEGIN PUBLIC KEY-----
MCowBQYDK2VwAyEAOcOvdc2ynP/XdBQRR+1OGSA/bauSFUXlUf5cJyPBkcE=
-----END PUBLIC KEY-----
`

function sortValue(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(sortValue)
  if (value && typeof value === 'object') {
    const obj = value as Record<string, unknown>
    const out: Record<string, unknown> = {}
    for (const key of Object.keys(obj).sort()) {
      const v = obj[key]
      if (v === undefined) continue
      out[key] = sortValue(v)
    }
    return out
  }
  return value
}

/** 与签名脚本保持一致的规范化 JSON：排除 signature，递归按 key 排序 */
export function canonicalizeProvenance(manifest: Record<string, unknown>): string {
  const copy: Record<string, unknown> = {}
  for (const [key, value] of Object.entries(manifest || {})) {
    if (key === 'signature' || value === undefined) continue
    copy[key] = value
  }
  return JSON.stringify(sortValue(copy))
}

function readJson<T>(file: string): T | null {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8')) as T
  } catch {
    return null
  }
}

async function rawFileSystem(): Promise<typeof fs> {
  // app.asar 本身是归档文件；Electron 的 asar 补丁会拦截普通 fs 对 .asar 路径的读取，
  // 这里用 original-fs 直接读取归档文件的原始字节，才能计算与签发时一致的 SHA-256。
  // 非 Electron 环境（单元测试）回退到普通 fs。
  try {
    const mod = await import('original-fs')
    const resolved = (mod as unknown as { default?: typeof fs }).default || (mod as unknown as typeof fs)
    return resolved
  } catch {
    return fs
  }
}

async function sha256File(file: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const hash = crypto.createHash('sha256')
    void rawFileSystem().then((fsImpl) => {
      const stream = fsImpl.createReadStream(file)
      stream.on('error', reject)
      stream.on('data', (chunk) => hash.update(chunk))
      stream.on('end', () => resolve(hash.digest('hex')))
    }, reject)
  })
}

function emptyInfo(installedVersion: string): ProvenanceInfo {
  return {
    status: 'invalid',
    message: '安装包校验失败，请从项目发布页重新下载',
    code: '',
    product: '',
    version: '',
    buildId: '',
    buildDate: '',
    channel: '',
    channelLabel: '',
    issuer: '',
    pkgSha256: '',
    verifyUrl: '',
    installedVersion,
    authExpires: '',
    expired: false,
    authorized: false
  }
}

export interface ProvenanceServiceOptions {
  packaged: boolean
  version: string
  resourcesPath: string
  verifyBase?: string
  /** 仅用于测试注入；生产环境使用内置公钥 */
  publicKeyPem?: string
  /** 仅用于测试注入当前时间 */
  now?: Date
  /**
   * 是否启用安装包来源校验。公开源码构建默认关闭。
   * 未显式传入时，提供 publicKeyPem/verifyBase 或设置 DAWNSTACK_PROVENANCE_ENABLED=1 才启用。
   */
  enabled?: boolean
}

/**
 * 读取包内 provenance.json / provenance.json.sig：
 * 1) 用内置公钥验证 Ed25519 签名；2) 校验当前 app.asar 与清单中的 pkg_sha256 一致。
 * 不包含任何签发能力，只有公钥与校验逻辑。
 */
export class ProvenanceService {
  private cached: Promise<ProvenanceInfo> | null = null
  private readonly enabled: boolean

  constructor(private readonly opts: ProvenanceServiceOptions) {
    this.enabled =
      opts.enabled ??
      (opts.publicKeyPem !== undefined ||
        opts.verifyBase !== undefined ||
        process.env.DAWNSTACK_PROVENANCE_ENABLED === '1')
  }

  get(): Promise<ProvenanceInfo> {
    if (!this.cached) this.cached = this.inspect()
    return this.cached
  }

  private async inspect(): Promise<ProvenanceInfo> {
    const installedVersion = this.opts.version
    if (!this.opts.packaged || __DAWNSTACK_LOCAL_BUILD__) {
      return {
        ...emptyInfo(installedVersion),
        status: 'dev',
        message: __DAWNSTACK_LOCAL_BUILD__ && this.opts.packaged ? '本机开发构建（未发布、未签发）' : '开发环境（未签发）',
        authorized: true,
        reason: __DAWNSTACK_LOCAL_BUILD__ && this.opts.packaged ? 'local build override' : 'not packaged'
      }
    }
    if (!this.enabled) {
      return {
        ...emptyInfo(installedVersion),
        status: 'dev',
        message: '公开源码构建（未启用安装包来源校验）',
        authorized: true,
        reason: 'verification disabled'
      }
    }

    const file = path.join(this.opts.resourcesPath, PROVENANCE_FILE)
    const sigFile = path.join(this.opts.resourcesPath, PROVENANCE_SIG_FILE)
    const manifest = readJson<ProvenanceManifest>(file)
    const signature = readJson<ProvenanceSignature>(sigFile)
    if (!manifest) {
      return { ...emptyInfo(installedVersion), reason: `missing ${PROVENANCE_FILE}` }
    }
    const info: ProvenanceInfo = {
      ...emptyInfo(installedVersion),
      code: String(manifest.code || ''),
      product: String(manifest.product || ''),
      version: String(manifest.version || ''),
      buildId: String(manifest.build_id || ''),
      buildDate: String(manifest.build_date || ''),
      channel: String(manifest.channel || ''),
      channelLabel: provenanceChannelLabel(manifest.channel),
      issuer: String(manifest.issuer || ''),
      pkgSha256: String(manifest.pkg_sha256 || ''),
      authExpires: String(manifest.auth_expires || '').trim()
    }

    const fail = (reason: string): ProvenanceInfo => ({
      ...info,
      status: 'invalid',
      message: '安装包校验失败，请从项目发布页重新下载',
      reason
    })

    if (manifest.schema !== PROVENANCE_SCHEMA) return fail(`unsupported schema ${String(manifest.schema)}`)
    if (manifest.product !== PROVENANCE_PRODUCT) return fail('product mismatch')
    if (!isAcceptedProvenanceIssuer(String(manifest.issuer || ''))) return fail('issuer mismatch')
    if (!manifest.code || !manifest.pkg_sha256 || !manifest.version) return fail('incomplete manifest')
    if (info.authExpires && !/^\d{4}-\d{2}-\d{2}$/.test(info.authExpires)) return fail('invalid auth_expires')
    if (manifest.version !== installedVersion) return fail(`version mismatch ${manifest.version} != ${installedVersion}`)
    if (!signature) return fail(`missing ${PROVENANCE_SIG_FILE}`)

    let signatureOk = false
    try {
      signatureOk =
        signature.alg === 'ed25519' &&
        signature.keyId === PROVENANCE_KEY_ID &&
        crypto.verify(
          null,
          Buffer.from(canonicalizeProvenance(manifest as unknown as Record<string, unknown>), 'utf8'),
          crypto.createPublicKey(this.opts.publicKeyPem || PROVENANCE_PUBLIC_KEY),
          Buffer.from(String(signature.value || ''), 'base64')
        )
    } catch {
      signatureOk = false
    }
    if (!signatureOk) return fail('signature verification failed')

    const asarPath = path.join(this.opts.resourcesPath, 'app.asar')
    let actualHash = ''
    try {
      actualHash = await sha256File(asarPath)
    } catch (e) {
      return fail(`cannot read app.asar: ${e instanceof Error ? e.message : String(e)} (${asarPath})`)
    }
    if (actualHash.toLowerCase() !== String(manifest.pkg_sha256).toLowerCase()) {
      return fail('app.asar hash mismatch')
    }

    const expired = info.authExpires ? isAuthorizationExpired(info.authExpires, this.opts.now) : false
    return {
      ...info,
      status: 'valid',
      message: '签名校验通过（本地验签）',
      expired,
      authorized: !expired,
      verifyUrl: buildVerifyUrl(manifest.code, this.opts.verifyBase || process.env.DAWNSTACK_VERIFY_BASE || DEFAULT_VERIFY_BASE)
    }
  }
}
