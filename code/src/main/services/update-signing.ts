import crypto from 'node:crypto'

/**
 * 公开版不内置更新清单签名公钥/密钥标识。
 * 部署者需要校验更新清单签名时，通过 DAWNSTACK_UPDATE_SIGNING_PUBLIC_KEY
 * （PEM；也可用字面量 \n 表示换行）与可选 DAWNSTACK_UPDATE_SIGNING_KEY_ID 配置。
 */
export const UPDATE_SIGNING_KEY_ID = ''

export const UPDATE_SIGNING_PUBLIC_KEY = ''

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

/** 规范化更新清单 JSON（排除 signature 字段、递归按 key 排序），用于签名与验签 */
export function canonicalizeUpdateManifest(manifest: Record<string, unknown>): string {
  const copy: Record<string, unknown> = {}
  for (const [key, value] of Object.entries(manifest)) {
    if (key === 'signature' || value === undefined) continue
    copy[key] = value
  }
  return JSON.stringify(sortValue(copy))
}

export interface UpdateSignatureCheck {
  ok: boolean
  message?: string
}

export function verifyUpdateManifestSignature(
  manifest: Record<string, unknown>,
  publicKeyPem: string = UPDATE_SIGNING_PUBLIC_KEY,
  expectedKeyId: string = UPDATE_SIGNING_KEY_ID
): UpdateSignatureCheck {
  const rawSig = manifest.signature
  if (!rawSig || typeof rawSig !== 'object' || Array.isArray(rawSig)) {
    return { ok: false, message: '更新清单缺少数字签名' }
  }
  const sig = rawSig as Record<string, unknown>
  if (sig.alg !== 'ed25519') return { ok: false, message: `不支持的签名算法：${String(sig.alg ?? '')}` }
  if (expectedKeyId && sig.keyId !== expectedKeyId) {
    return { ok: false, message: `签名密钥不匹配：${String(sig.keyId ?? '')}` }
  }
  if (typeof sig.value !== 'string' || !sig.value.trim()) return { ok: false, message: '签名为空' }
  try {
    const data = Buffer.from(canonicalizeUpdateManifest(manifest), 'utf8')
    const signature = Buffer.from(sig.value, 'base64')
    const ok = crypto.verify(null, data, publicKeyPem, signature)
    return ok ? { ok: true } : { ok: false, message: '签名校验不通过' }
  } catch (e) {
    return { ok: false, message: e instanceof Error ? e.message : String(e) }
  }
}
