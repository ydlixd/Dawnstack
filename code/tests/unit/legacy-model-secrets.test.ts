import crypto from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { describe, expect, it } from 'vitest'
import { decryptOscryptV10, migrateLegacyModelSecrets, readLegacyMasterKey } from '@main/utils/legacy-model-secrets'

function makeKey(seed: string): Buffer {
  return crypto.createHash('sha256').update(seed).digest()
}

function encryptV10(plain: string, key: Buffer): string {
  const nonce = crypto.randomBytes(12)
  const cipher = crypto.createCipheriv('aes-256-gcm', key, nonce)
  const ct = Buffer.concat([cipher.update(plain, 'utf8'), cipher.final()])
  const tag = cipher.getAuthTag()
  return 'enc:' + Buffer.concat([Buffer.from('v10', 'ascii'), nonce, ct, tag]).toString('base64')
}

function readConfig(dir: string): { customModels: { id: string; apiKey?: string }[] } {
  return JSON.parse(fs.readFileSync(path.join(dir, 'config.json'), 'utf8')) as {
    customModels: { id: string; apiKey?: string }[]
  }
}

function makeDirs(): { root: string; current: string; legacy: string } {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dawnstack-secret-migrate-'))
  const current = path.join(root, 'dawnstack')
  const legacy = path.join(root, 'qianshou')
  fs.mkdirSync(current, { recursive: true })
  fs.mkdirSync(legacy, { recursive: true })
  return { root, current, legacy }
}

describe('旧版安全存储密钥迁移', () => {
  it('可解密旧 OSCrypt v10 数据，错误主密钥返回 null', () => {
    const key = makeKey('legacy-key')
    const stored = encryptV10('ark-secret-value', key)
    expect(decryptOscryptV10(stored, key)).toBe('ark-secret-value')
    expect(decryptOscryptV10(stored, makeKey('other-key'))).toBeNull()
    expect(decryptOscryptV10('not-encrypted', key)).toBeNull()
  })

  it('把旧数据目录加密的 API Key 用当前安全存储重新加密', () => {
    const { root, current, legacy } = makeDirs()
    const legacyKey = makeKey('legacy-key')
    const currentKey = makeKey('current-key')
    const legacyStored = encryptV10('ark-live-secret', legacyKey)
    fs.writeFileSync(
      path.join(legacy, 'config.json'),
      JSON.stringify({
        customModels: [{ id: 'cm1', name: 'Ark', modelId: 'ep-x', baseUrl: 'https://ark.example/v1', apiKey: legacyStored, agentKeys: [] }]
      }),
      'utf8'
    )
    fs.writeFileSync(
      path.join(current, 'config.json'),
      JSON.stringify({
        customModels: [{ id: 'cm1', name: 'Ark', modelId: 'ep-x', baseUrl: 'https://ark.example/v1', apiKey: legacyStored, agentKeys: [] }]
      }),
      'utf8'
    )
    try {
      const result = migrateLegacyModelSecrets({
        userDataDir: current,
        legacyDir: legacy,
        currentDecrypt: (stored) => decryptOscryptV10(stored, currentKey),
        currentEncrypt: (plain) => encryptV10(plain, currentKey),
        readMasterKey: () => legacyKey
      })
      expect(result).toMatchObject({ migrated: 1, restored: 0, skipped: false })
      const migrated = readConfig(current).customModels[0].apiKey || ''
      expect(migrated.startsWith('enc:')).toBe(true)
      expect(decryptOscryptV10(migrated, currentKey)).toBe('ark-live-secret')
      expect(decryptOscryptV10(migrated, legacyKey)).toBeNull()

      const second = migrateLegacyModelSecrets({
        userDataDir: current,
        legacyDir: legacy,
        currentDecrypt: (stored) => decryptOscryptV10(stored, currentKey),
        currentEncrypt: (plain) => encryptV10(plain, currentKey),
        readMasterKey: () => legacyKey
      })
      expect(second).toMatchObject({ migrated: 0, restored: 0, skipped: true, reason: 'already-migrated' })
    } finally {
      fs.rmSync(root, { recursive: true, force: true })
    }
  })

  it('当前配置中已被清空的 API Key 可从旧配置恢复一次', () => {
    const { root, current, legacy } = makeDirs()
    const legacyKey = makeKey('legacy-key')
    const currentKey = makeKey('current-key')
    const legacyStored = encryptV10('ark-recovered', legacyKey)
    fs.writeFileSync(
      path.join(legacy, 'config.json'),
      JSON.stringify({
        customModels: [{ id: 'cm1', modelId: 'ep-x', baseUrl: 'https://ark.example/v1', apiKey: legacyStored }]
      }),
      'utf8'
    )
    fs.writeFileSync(
      path.join(current, 'config.json'),
      JSON.stringify({
        customModels: [{ id: 'cm1', modelId: 'ep-x', baseUrl: 'https://ark.example/v1', apiKey: '' }]
      }),
      'utf8'
    )
    try {
      const result = migrateLegacyModelSecrets({
        userDataDir: current,
        legacyDir: legacy,
        currentDecrypt: (stored) => decryptOscryptV10(stored, currentKey),
        currentEncrypt: (plain) => encryptV10(plain, currentKey),
        readMasterKey: () => legacyKey
      })
      expect(result).toMatchObject({ migrated: 0, restored: 1, skipped: false })
      expect(decryptOscryptV10(readConfig(current).customModels[0].apiKey || '', currentKey)).toBe('ark-recovered')
    } finally {
      fs.rmSync(root, { recursive: true, force: true })
    }
  })

  it('主密钥不可用时不破坏当前配置，且下次启动可重试', () => {
    const { root, current, legacy } = makeDirs()
    const legacyStored = encryptV10('ark-live-secret', makeKey('legacy-key'))
    fs.writeFileSync(
      path.join(legacy, 'config.json'),
      JSON.stringify({ customModels: [{ id: 'cm1', apiKey: legacyStored }] }),
      'utf8'
    )
    fs.writeFileSync(
      path.join(current, 'config.json'),
      JSON.stringify({ customModels: [{ id: 'cm1', apiKey: legacyStored }] }),
      'utf8'
    )
    try {
      const result = migrateLegacyModelSecrets({
        userDataDir: current,
        legacyDir: legacy,
        currentDecrypt: () => null,
        currentEncrypt: (plain) => encryptV10(plain, makeKey('current-key')),
        readMasterKey: () => null
      })
      expect(result.reason).toBe('master-key-unavailable')
      expect(readConfig(current).customModels[0].apiKey).toBe(legacyStored)
      expect(fs.existsSync(path.join(current, '.legacy-model-secrets-migrated'))).toBe(false)
    } finally {
      fs.rmSync(root, { recursive: true, force: true })
    }
  })

  it('只读取显式传入的旧目录 Local State；缺失或格式非法时返回 null，不访问本机真实用户配置', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dawnstack-legacy-local-state-'))
    try {
      expect(readLegacyMasterKey(dir)).toBeNull()
      fs.writeFileSync(path.join(dir, 'Local State'), JSON.stringify({ os_crypt: { encrypted_key: 'not-a-valid-key' } }), 'utf8')
      expect(readLegacyMasterKey(dir)).toBeNull()
      fs.writeFileSync(path.join(dir, 'Local State'), JSON.stringify({ os_crypt: { encrypted_key: 'not-base64!' } }), 'utf8')
      expect(readLegacyMasterKey(dir)).toBeNull()
    } finally {
      fs.rmSync(dir, { recursive: true, force: true })
    }
  })
})
