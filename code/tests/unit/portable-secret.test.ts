import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { beforeAll, describe, expect, it } from 'vitest'
import { SettingsService } from '@main/services/settings.service'
import { configurePortableSecret, decryptPortableSecret, encryptPortableSecret } from '@main/utils/portable-secret'
import { aesGcmDecrypt, aesGcmEncrypt, loadLocalSecretKey } from '@main/utils/local-key'

const ARK_KEY = 'ark-test-portable-key-1234567890abcdef'

function deviceCodec(tag: string) {
  const prefix = `enc:${tag}:`
  return {
    encrypt(text: string): string {
      return prefix + Buffer.from(text, 'utf8').toString('base64')
    },
    decrypt(stored: string): string {
      if (!stored.startsWith(prefix)) throw new Error(`ciphertext is from another device (${tag})`)
      return Buffer.from(stored.slice(prefix.length), 'base64').toString('utf8')
    }
  }
}

describe('自定义模型 API Key 可移植加密备份', () => {
  // add by ydlixd 2026-12-22: 可移植加密改用本机密钥后，密钥目录由 configurePortableSecret 指定。
  // 这里显式指向临时目录，避免 loadLocalSecretKey 在进程工作目录（仓库内）落盘 .secret.key。
  beforeAll(() => {
    configurePortableSecret(fs.mkdtempSync(path.join(os.tmpdir(), 'dawnstack-portable-key-')))
  })

  it('可移植密文可加解密，篡改后无法解密', () => {
    const enc = encryptPortableSecret(ARK_KEY)
    // add by ydlixd 2026-12-22: 安全修复 M-01，密文前缀由 p1:（固定应用级密钥）改为 p2:（本机随机密钥）
    expect(enc.startsWith('p2:')).toBe(true)
    expect(enc).not.toContain(ARK_KEY)
    expect(decryptPortableSecret(enc)).toBe(ARK_KEY)
    const tampered = enc.slice(0, -4) + (enc.slice(-4) === 'AAAA' ? 'BBBB' : 'AAAA')
    expect(decryptPortableSecret(tampered)).toBeNull()
    expect(decryptPortableSecret('garbage')).toBeNull()
  })

  it('旧 p1: 固定密钥备份不再解密，新写入一律为使用本机密钥的 p2:', () => {
    const legacyCipher = 'p1:' + Buffer.from('legacy-ciphertext').toString('base64')
    expect(decryptPortableSecret(legacyCipher)).toBeNull()
    expect(encryptPortableSecret(ARK_KEY).startsWith('p2:')).toBe(true)
  })

  it('旧电脑保存后配置带 apiKeyPortable；复制到另一台电脑后不再能解密，需用户重新输入 Key', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dawnstack-portable-'))
    const cfgPath = path.join(dir, 'config.json')
    const svcA = new SettingsService(dir, true, deviceCodec('A'))
    svcA.update({
      customModels: [
        {
          id: 'cm1',
          name: '示例模型',
          modelId: 'ep-ark',
          baseUrl: 'https://ark.example.com/api/v3',
          apiKey: ARK_KEY,
          agentKeys: [],
          createdAt: 1,
          protocol: 'openai'
        }
      ]
    })
    const onDiskA = JSON.parse(fs.readFileSync(cfgPath, 'utf8')) as {
      customModels: { apiKey: string; apiKeyPortable?: string }[]
    }
    expect(onDiskA.customModels[0].apiKey.startsWith('enc:A:')).toBe(true)
    // add by ydlixd 2026-12-22: 安全修复 M-01，便携备份密文前缀为 p2:（本机密钥）
    expect(onDiskA.customModels[0].apiKeyPortable?.startsWith('p2:')).toBe(true)
    // 明文 Key 不能出现在配置文件中
    expect(fs.readFileSync(cfgPath, 'utf8')).not.toContain(ARK_KEY)

    // 把配置复制到另一台电脑：新设备的安全存储无法解密 enc:A 密文，
    // 且 p2: 便携备份由旧设备本机密钥加密，新设备同样无法解密。
    // add by ydlixd 2026-12-22: 安全修复 M-01，这是移除固定应用级密钥后的预期安全属性（备份不再跨设备可解），
    // 因此断言由「自动恢复」反转为「明确标记为不可解密、由用户重新填写」。
    const dirB = fs.mkdtempSync(path.join(os.tmpdir(), 'dawnstack-portable-b-'))
    fs.copyFileSync(cfgPath, path.join(dirB, 'config.json'))
    const svcB = new SettingsService(dirB, true, deviceCodec('B'))
    const loaded = svcB.get().customModels[0]
    expect(loaded.apiKey).toBe('')
    expect(loaded.apiKeyState).toBe('undecryptable')

    // 用户未重新输入 Key 时，保存必须原样保留旧密文，避免误清空（换回旧电脑仍可恢复）
    svcB.update({ customModels: svcB.get().customModels })
    const onDiskB = JSON.parse(fs.readFileSync(path.join(dirB, 'config.json'), 'utf8')) as {
      customModels: { apiKey: string; apiKeyPortable?: string; apiKeyState?: string }[]
    }
    expect(onDiskB.customModels[0].apiKey.startsWith('enc:A:')).toBe(true)
    expect(onDiskB.customModels[0].apiKeyPortable?.startsWith('p2:')).toBe(true)
    expect(onDiskB.customModels[0].apiKeyState).toBeUndefined()
    expect(fs.readFileSync(path.join(dirB, 'config.json'), 'utf8')).not.toContain(ARK_KEY)

    // 重启后状态保持为不可解密，不会静默当作空 Key 发起请求
    const again = new SettingsService(dirB, true, deviceCodec('B'))
    expect(again.get().customModels[0].apiKey).toBe('')
    expect(again.get().customModels[0].apiKeyState).toBe('undecryptable')
  })

  it('旧配置没有便携备份且密文本机无法解密时，仍明确标记为需重新输入并保留原密文', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dawnstack-portable-legacy-'))
    const original = 'enc:OTHER-DEVICE-ONLY-CIPHERTEXT'
    fs.writeFileSync(
      path.join(dir, 'config.json'),
      JSON.stringify({
        customModels: [
          { id: 'cm1', name: 'Ark', modelId: 'ep-ark', baseUrl: 'https://ark.example.com/api/v3', apiKey: original, agentKeys: [], createdAt: 1 }
        ]
      }),
      'utf8'
    )
    const svc = new SettingsService(dir, true, deviceCodec('B'))
    expect(svc.get().customModels[0].apiKey).toBe('')
    expect(svc.get().customModels[0].apiKeyState).toBe('undecryptable')
    svc.update({ customModels: svc.get().customModels })
    const saved = JSON.parse(fs.readFileSync(path.join(dir, 'config.json'), 'utf8')) as {
      customModels: { apiKey: string; apiKeyPortable?: string }[]
    }
    expect(saved.customModels[0].apiKey).toBe(original)
    expect(saved.customModels[0].apiKeyPortable).toBeUndefined()
  })

  it('本机密钥密文前缀 loc: 能被识别并解密（safeStorage 不可用场景）', () => {
    // add by ydlixd 2026-12-22: 安全修复 M-04 配套回归测试。
    // 曾因加载时的识别正则只写了 /^(enc|b64):/ 而漏掉 loc:，
    // 导致 safeStorage 不可用时保存的 Key 不被解密、以密文形式直接发往上游（必然 401）。
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dawnstack-loc-prefix-'))
    const key = loadLocalSecretKey(dir)
    const cipher = 'loc:' + aesGcmEncrypt(key, ARK_KEY)
    fs.writeFileSync(
      path.join(dir, 'config.json'),
      JSON.stringify({
        customModels: [
          { id: 'cm1', name: 'Ark', modelId: 'ep-ark', baseUrl: 'https://ark.example.com/api/v3', apiKey: cipher, agentKeys: [], createdAt: 1 }
        ]
      }),
      'utf8'
    )
    const locCodec = {
      encrypt(text: string): string {
        return 'loc:' + aesGcmEncrypt(key, text)
      },
      decrypt(stored: string): string {
        if (!stored.startsWith('loc:')) throw new Error('unsupported prefix')
        const plain = aesGcmDecrypt(key, stored.slice(4))
        if (plain === null) throw new Error('cannot decrypt')
        return plain
      }
    }
    const svc = new SettingsService(dir, true, locCodec)
    expect(svc.get().customModels[0].apiKey).toBe(ARK_KEY)
    expect(svc.get().customModels[0].apiKeyState).toBe('ok')
  })
})
