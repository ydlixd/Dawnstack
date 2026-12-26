import { aesGcmDecrypt, aesGcmEncrypt, loadLocalSecretKey } from './local-key'

/**
 * 自定义大模型 API Key 的「可移植备份」加密（安全加固版）。
 *
 * - 旧版本曾使用固定应用级密钥做备份（该密钥随安装包分发，已彻底移除）。
 * - 当前密文前缀 p2:，密钥来自本机 userData/.secret.key（0600 权限，非安装包内容）。
 *   备份因此不具备跨设备解密能力，换机后由用户重新填写 API Key。
 * - 读到旧 p1: 密文时按不可解密处理，由用户重新输入；不保留任何固定密钥兼容路径。
 */
const PREFIX = 'p2:'

let userDataDir = ''

/** 由 SettingsService 在构造时调用，指定本机密钥所在目录。 */
export function configurePortableSecret(dir: string): void {
  userDataDir = dir
}

export function encryptPortableSecret(plain: string): string {
  const text = String(plain || '')
  if (!text) return ''
  const key = loadLocalSecretKey(userDataDir || process.cwd())
  return PREFIX + aesGcmEncrypt(key, text)
}

export function decryptPortableSecret(stored: unknown): string | null {
  const text = typeof stored === 'string' ? stored : ''
  if (!text) return null
  if (text.startsWith(PREFIX)) {
    return aesGcmDecrypt(loadLocalSecretKey(userDataDir || process.cwd()), text.slice(PREFIX.length))
  }
  return null
}
