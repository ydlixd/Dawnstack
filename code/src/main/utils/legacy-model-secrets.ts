import crypto from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import { execFileSync } from 'node:child_process'

const MARKER_NAME = '.legacy-model-secrets-migrated'

export interface LegacyModelSecretMigrationOptions {
  userDataDir: string
  legacyDir: string
  /** 使用当前 dawnstack 安全存储尝试解密；失败返回 null */
  currentDecrypt: (stored: string) => string | null
  /** 使用当前 dawnstack 安全存储重新加密 */
  currentEncrypt: (plain: string) => string
  /** 便于测试注入旧 Local State 主密钥的读取实现 */
  readMasterKey?: (legacyDir: string) => Buffer | null
  logger?: (message: string) => void
}

export interface LegacyModelSecretMigrationResult {
  migrated: number
  restored: number
  skipped: boolean
  reason?: string
}

type LooseRecord = Record<string, unknown>

function isRecord(value: unknown): value is LooseRecord {
  return !!value && typeof value === 'object' && !Array.isArray(value)
}

/**
 * 解密 Chromium OSCrypt v10 格式（AES-256-GCM）。
 * 结构：'v10' + 12 字节 nonce + 密文 + 16 字节认证标签（无 AAD）。
 */
export function decryptOscryptV10(stored: string, masterKey: Buffer): string | null {
  try {
    if (!/^enc:/i.test(stored) || masterKey.length !== 32) return null
    const raw = Buffer.from(stored.slice(4), 'base64')
    if (raw.length < 3 + 12 + 16 || raw.subarray(0, 3).toString('ascii') !== 'v10') return null
    const decipher = crypto.createDecipheriv('aes-256-gcm', masterKey, raw.subarray(3, 15))
    decipher.setAuthTag(raw.subarray(raw.length - 16))
    const plain = Buffer.concat([decipher.update(raw.subarray(15, raw.length - 16)), decipher.final()])
    return plain.toString('utf8')
  } catch {
    return null
  }
}

/**
 * 读取旧 qianshou 数据目录的 Local State，使用 Windows DPAPI 解出 OSCrypt 主密钥。
 * 该密钥用于解密从旧目录迁移过来、但无法用新目录密钥解密的 API Key。
 */
export function readLegacyMasterKey(legacyDir: string): Buffer | null {
  try {
    const localStatePath = path.join(legacyDir, 'Local State')
    if (!fs.existsSync(localStatePath)) return null
    const state = JSON.parse(fs.readFileSync(localStatePath, 'utf8')) as { os_crypt?: { encrypted_key?: unknown } }
    const encoded = state?.os_crypt?.encrypted_key
    if (typeof encoded !== 'string' || !encoded) return null
    const wrapped = Buffer.from(encoded, 'base64')
    if (wrapped.length <= 5 || wrapped.subarray(0, 5).toString('ascii') !== 'DPAPI') return null
    const blobBase64 = wrapped.subarray(5).toString('base64')
    const statement = [
      '$ErrorActionPreference = "Stop"',
      'Add-Type -AssemblyName System.Security',
      `$b=[Convert]::FromBase64String('${blobBase64}')`,
      '$d=[System.Security.Cryptography.ProtectedData]::Unprotect($b, $null, [System.Security.Cryptography.DataProtectionScope]::CurrentUser)',
      '[Convert]::ToBase64String($d)'
    ].join('; ')
    const powershell = path.join(
      process.env.SystemRoot || 'C:\\Windows',
      'System32',
      'WindowsPowerShell',
      'v1.0',
      'powershell.exe'
    )
    const output = execFileSync(
      powershell,
      ['-NoProfile', '-NonInteractive', '-WindowStyle', 'Hidden', '-Command', statement],
      { encoding: 'utf8', timeout: 15000, windowsHide: true, stdio: ['ignore', 'pipe', 'ignore'] }
    )
    const lines = output
      .trim()
      .split(/\r?\n/)
      .map((line) => line.trim())
      .filter(Boolean)
    const key = Buffer.from(lines[lines.length - 1] || '', 'base64')
    return key.length === 32 ? key : null
  } catch {
    return null
  }
}

function findLegacyModel(models: unknown[], target: LooseRecord): LooseRecord | undefined {
  const objects = models.filter(isRecord)
  const id = typeof target.id === 'string' ? target.id : ''
  if (id) {
    const byId = objects.find((m) => m.id === id)
    if (byId) return byId
  }
  const modelId = typeof target.modelId === 'string' ? target.modelId : ''
  const baseUrl = typeof target.baseUrl === 'string' ? target.baseUrl : ''
  if (modelId) {
    const exact = objects.filter((m) => m.modelId === modelId && (!baseUrl || m.baseUrl === baseUrl))
    if (exact.length === 1) return exact[0]
    const byModel = objects.filter((m) => m.modelId === modelId)
    if (byModel.length === 1) return byModel[0]
  }
  return undefined
}

/**
 * 迁移旧 qianshou → dawnstack 后失效的自定义大模型 API Key。
 *
 * Electron safeStorage（Windows OSCrypt）与用户数据目录的 Local State 绑定；改名后新目录会
 * 生成新的主密钥，直接复制 config.json 会使旧 enc: 值无法解密。该函数在首次启动时用旧
 * Local State 的主密钥解密旧值，再用当前 dawnstack 的安全存储重新加密；对已被清空的 Key
 * 会尝试从旧配置中按模型 ID 恢复一次。
 */
export function migrateLegacyModelSecrets(opts: LegacyModelSecretMigrationOptions): LegacyModelSecretMigrationResult {
  const markerPath = path.join(opts.userDataDir, MARKER_NAME)
  if (fs.existsSync(markerPath)) return { migrated: 0, restored: 0, skipped: true, reason: 'already-migrated' }

  const writeMarker = (): void => {
    try {
      fs.mkdirSync(opts.userDataDir, { recursive: true })
      fs.writeFileSync(markerPath, new Date().toISOString(), 'utf8')
    } catch {
      // 标记写入失败不影响已完成的迁移
    }
  }

  const legacyConfigPath = path.join(opts.legacyDir, 'config.json')
  if (!fs.existsSync(legacyConfigPath)) {
    writeMarker()
    return { migrated: 0, restored: 0, skipped: true, reason: 'no-legacy-config' }
  }
  const currentConfigPath = path.join(opts.userDataDir, 'config.json')
  if (!fs.existsSync(currentConfigPath)) {
    return { migrated: 0, restored: 0, skipped: true, reason: 'no-current-config' }
  }

  let currentConfig: LooseRecord
  let legacyConfig: LooseRecord
  try {
    const parsedCurrent = JSON.parse(fs.readFileSync(currentConfigPath, 'utf8')) as unknown
    const parsedLegacy = JSON.parse(fs.readFileSync(legacyConfigPath, 'utf8')) as unknown
    if (!isRecord(parsedCurrent) || !isRecord(parsedLegacy)) throw new Error('config is not an object')
    currentConfig = parsedCurrent
    legacyConfig = parsedLegacy
  } catch {
    opts.logger?.('legacy model secrets: config parse failed')
    return { migrated: 0, restored: 0, skipped: true, reason: 'invalid-config' }
  }

  const currentModels = Array.isArray(currentConfig.customModels) ? currentConfig.customModels : []
  const legacyModels = Array.isArray(legacyConfig.customModels) ? legacyConfig.customModels : []
  if (currentModels.length === 0) {
    writeMarker()
    return { migrated: 0, restored: 0, skipped: true, reason: 'no-models' }
  }

  let masterKey: Buffer | null | undefined
  let masterKeyLoaded = false
  const loadMasterKey = (): Buffer | null => {
    if (!masterKeyLoaded) {
      masterKeyLoaded = true
      try {
        masterKey = (opts.readMasterKey || readLegacyMasterKey)(opts.legacyDir)
      } catch {
        masterKey = null
      }
    }
    return masterKey || null
  }

  let migrated = 0
  let restored = 0
  let changed = false
  let masterKeyMissing = false

  for (const rawModel of currentModels) {
    if (!isRecord(rawModel)) continue
    const stored = typeof rawModel.apiKey === 'string' ? rawModel.apiKey : ''
    if (/^enc:/i.test(stored)) {
      let decryptedNow: string | null = null
      try {
        decryptedNow = opts.currentDecrypt(stored)
      } catch {
        decryptedNow = null
      }
      if (decryptedNow !== null) continue
      const key = loadMasterKey()
      const plain = key ? decryptOscryptV10(stored, key) : null
      if (plain) {
        rawModel.apiKey = opts.currentEncrypt(plain)
        migrated += 1
        changed = true
      } else if (!key) {
        masterKeyMissing = true
      }
      continue
    }
    if (!stored) {
      const legacyModel = findLegacyModel(legacyModels, rawModel)
      if (!legacyModel) continue
      const legacyStored = typeof legacyModel.apiKey === 'string' ? legacyModel.apiKey : ''
      if (!/^enc:/i.test(legacyStored)) continue
      const key = loadMasterKey()
      if (!key) {
        masterKeyMissing = true
        continue
      }
      const plain = decryptOscryptV10(legacyStored, key)
      if (plain) {
        rawModel.apiKey = opts.currentEncrypt(plain)
        restored += 1
        changed = true
      }
    }
  }

  if (changed) {
    try {
      fs.writeFileSync(currentConfigPath, JSON.stringify(currentConfig, null, 2) + '\n', 'utf8')
    } catch {
      opts.logger?.('legacy model secrets: write failed')
      return { migrated: 0, restored: 0, skipped: false, reason: 'write-failed' }
    }
  }
  if (!masterKeyMissing) writeMarker()
  opts.logger?.(`legacy model secrets: migrated=${migrated} restored=${restored}`)
  return {
    migrated,
    restored,
    skipped: false,
    ...(masterKeyMissing ? { reason: 'master-key-unavailable' } : {})
  }
}
