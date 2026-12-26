import crypto from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'

/**
 * 本机随机密钥（32 字节，落盘权限 0600）。
 *
 * 用途：当 Electron safeStorage 不可用（如 Linux 无 keyring）时，替代原先的 base64 明文回退；
 * 以及自定义模型 API Key 的本机备份加密。
 *
 * 安全属性：密钥只存在于用户本机 userData 目录，不随安装包分发、不进版本库，
 * 因此密文不具备跨设备解密能力（这是预期的安全属性）。
 */
const FILE_NAME = '.secret.key'

// add by ydlixd 2026-12-22: 安全修复 M-04 配套修正，改为按目录缓存。
// 原实现为单例（cached + cachedDir），当调用方使用不同目录（index.ts 用 app.getPath('userData')，
// cloud.service.ts 用 this.dataDir）时会复用先到者的密钥，与「按目录缓存」的注释语义不符，
// 也会在切换目录（测试、多用户场景）时误用其它目录的密钥。
const cache = new Map<string, Buffer>()

export function loadLocalSecretKey(userDataDir: string): Buffer {
  const dir = userDataDir || process.cwd()
  const hit = cache.get(dir)
  if (hit) return hit
  const file = path.join(dir, FILE_NAME)
  try {
    const buf = fs.readFileSync(file)
    if (buf.length === 32) {
      cache.set(dir, buf)
      return buf
    }
  } catch {
    // 首次创建或不可读
  }
  const key = crypto.randomBytes(32)
  try {
    fs.mkdirSync(dir, { recursive: true })
    fs.writeFileSync(file, key, { mode: 0o600 })
    try {
      fs.chmodSync(file, 0o600)
    } catch {
      // Windows 无 chmod 语义
    }
  } catch {
    // 落盘失败时退化为进程内密钥：重启后旧密文不可解密，由上层引导用户重填
  }
  cache.set(dir, key)
  return key
}

/** 重置进程内密钥缓存（仅测试使用）。 */
export function resetLocalSecretKeyCache(): void {
  cache.clear()
}

export function aesGcmEncrypt(key: Buffer, plain: string): string {
  const iv = crypto.randomBytes(12)
  const cipher = crypto.createCipheriv('aes-256-gcm', key, iv)
  const data = Buffer.concat([cipher.update(plain, 'utf8'), cipher.final()])
  return Buffer.concat([iv, cipher.getAuthTag(), data]).toString('base64')
}

export function aesGcmDecrypt(key: Buffer, payload: string): string | null {
  try {
    const raw = Buffer.from(payload, 'base64')
    if (raw.length < 12 + 16 + 1) return null
    const decipher = crypto.createDecipheriv('aes-256-gcm', key, raw.subarray(0, 12))
    decipher.setAuthTag(raw.subarray(12, 28))
    return Buffer.concat([decipher.update(raw.subarray(28)), decipher.final()]).toString('utf8')
  } catch {
    return null
  }
}
