import crypto from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { describe, expect, it } from 'vitest'
import { ProvenanceService, canonicalizeProvenance } from '@main/services/provenance.service'
import {
  DEFAULT_VERIFY_BASE,
  INVALID_PROVENANCE_LOGIN_MESSAGE,
  PROVENANCE_KEY_ID,
  PROVENANCE_SCHEMA,
  buildVerifyUrl,
  provenanceLoginBlock,
  provenanceChannelLabel
} from '@shared/provenance'

function setup(
  opts: {
    version?: string
    installedVersion?: string
    channel?: string
    asarContent?: string
    publicKeyPem?: string
    privateKeyPem?: string
    tamperAsar?: boolean
    badSignature?: boolean
    issuer?: string
    authExpires?: string
    now?: Date
  } = {}
) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dawnstack-provenance-'))
  const resources = path.join(dir, 'resources')
  fs.mkdirSync(resources, { recursive: true })
  const keys = crypto.generateKeyPairSync('ed25519')
  const privateKeyPem = opts.privateKeyPem || keys.privateKey.export({ type: 'pkcs8', format: 'pem' }).toString()
  const publicKeyPem = opts.publicKeyPem || keys.publicKey.export({ type: 'spki', format: 'pem' }).toString()
  const version = opts.version || '1.2.0'
  const asarContent = opts.asarContent || 'dawnstack-app-payload'
  fs.writeFileSync(path.join(resources, 'app.asar'), asarContent)
  const asarHash = crypto.createHash('sha256').update(asarContent).digest('hex')
  const manifest = {
    schema: PROVENANCE_SCHEMA,
    product: 'Dawnstack',
    version,
    build_id: '20250115-9f3a2c',
    build_date: '2025-01-15',
    channel: opts.channel || 'official',
    code: 'XS-1.2.0-20250115-OEM01-9C2E4B1D',
    pkg_sha256: asarHash,
    issuer: opts.issuer || 'dawnstack-official',
    auth_expires: opts.authExpires || '2099-12-31'
  }
  const privateKey = crypto.createPrivateKey(privateKeyPem)
  const value = crypto.sign(null, Buffer.from(canonicalizeProvenance(manifest), 'utf8'), privateKey).toString('base64')
  fs.writeFileSync(path.join(resources, 'provenance.json'), JSON.stringify(manifest, null, 2))
  fs.writeFileSync(
    path.join(resources, 'provenance.json.sig'),
    JSON.stringify({ alg: 'ed25519', keyId: PROVENANCE_KEY_ID, value: opts.badSignature ? 'AAAA' : value }, null, 2)
  )
  if (opts.tamperAsar) fs.writeFileSync(path.join(resources, 'app.asar'), asarContent + '-tampered')
  const service = new ProvenanceService({
    packaged: true,
    version: opts.installedVersion || version,
    resourcesPath: resources,
    verifyBase: 'https://example.test/verify/',
    publicKeyPem,
    now: opts.now,
    enabled: true
  })
  return { service, resources, dir }
}

describe('安装包来源校验：包内清单与 Ed25519 校验', () => {
  it('签名与 app.asar 哈希一致时判定官方签发', async () => {
    const { service } = setup({ channel: 'github' })
    const info = await service.get()
    expect(info.status).toBe('valid')
    expect(info.message).toBe('签名校验通过（本地验签）')
    expect(info.code).toBe('XS-1.2.0-20250115-OEM01-9C2E4B1D')
    expect(info.buildId).toBe('20250115-9f3a2c')
    expect(info.channelLabel).toBe('GitHub Releases')
    expect(info.issuer).toBe('dawnstack-official')
    expect(info.authExpires).toBe('2099-12-31')
    expect(info.expired).toBe(false)
    expect(info.authorized).toBe(true)
    expect(info.verifyUrl).toBe('https://example.test/verify/?code=XS-1.2.0-20250115-OEM01-9C2E4B1D')
  })

  it('安装包被改动后判定来源异常', async () => {
    const { service } = setup({ tamperAsar: true })
    const info = await service.get()
    expect(info.status).toBe('invalid')
    expect(info.message).toBe('安装包校验失败，请从项目发布页重新下载')
    expect(info.reason).toBe('app.asar hash mismatch')
  })

  it('签名不匹配时判定来源异常', async () => {
    const { service } = setup({ badSignature: true })
    const info = await service.get()
    expect(info.status).toBe('invalid')
    expect(info.reason).toBe('signature verification failed')
  })

  it('清单版本与当前应用版本不一致时判定来源异常', async () => {
    const { service } = setup({ version: '1.2.0', installedVersion: '1.2.1' })
    const info = await service.get()
    expect(info.status).toBe('invalid')
    expect(info.reason).toBe('version mismatch 1.2.0 != 1.2.1')
  })

  it('开发环境不误报来源异常', async () => {
    const service = new ProvenanceService({ packaged: false, version: '1.2.0', resourcesPath: path.join(os.tmpdir(), 'nonexistent') })
    const info = await service.get()
    expect(info.status).toBe('dev')
    expect(info.message).toBe('开发环境（未签发）')
  })

  it('打包构建默认不启用来源校验，公开源码构建不会因缺少签名清单而阻断登录', async () => {
    const service = new ProvenanceService({
      packaged: true,
      version: '1.2.0',
      resourcesPath: path.join(os.tmpdir(), 'nonexistent'),
      enabled: false
    })
    const info = await service.get()
    expect(info.status).toBe('dev')
    expect(info.message).toBe('公开源码构建（未启用安装包来源校验）')
    expect(info.authorized).toBe(true)
    expect(provenanceLoginBlock(info)).toBeNull()
  })

  it('超过授权失效日期后判定授权失效', async () => {
    const { service } = setup({ authExpires: '2026-12-19', now: new Date(2026, 11, 20) })
    const info = await service.get()
    expect(info.status).toBe('valid')
    expect(info.expired).toBe(true)
    expect(info.authorized).toBe(false)
  })

  it('授权失效日期当日仍有效', async () => {
    const { service } = setup({ authExpires: '2026-12-19', now: new Date(2026, 11, 19) })
    const info = await service.get()
    expect(info.expired).toBe(false)
    expect(info.authorized).toBe(true)
  })

  it('兼容历史带后缀的签发方标识', async () => {
    const { service } = setup({ issuer: 'dawnstack-official-legacy' })
    const info = await service.get()
    expect(info.status).toBe('valid')
    expect(info.issuer).toBe('dawnstack-official-legacy')
  })

  it('溯源链接与渠道显示', () => {
    expect(buildVerifyUrl('XS-1', 'https://dawnstack.com/verify')).toBe('https://dawnstack.com/verify?code=XS-1')
    expect(DEFAULT_VERIFY_BASE).toBe('')
    expect(buildVerifyUrl('XS-1')).toBe('')
    expect(provenanceChannelLabel('official')).toBe('项目发布')
    expect(provenanceChannelLabel('partner-abc')).toBe('合作渠道')
    expect(provenanceChannelLabel('cdn')).toBe('CDN 分发')
    expect(provenanceChannelLabel('')).toBe('未知渠道')
  })

  it('启用校验时来源异常的安装包禁止登录，开发环境与签名通过的安装包不受影响', async () => {
    const tampered = await setup({ tamperAsar: true }).service.get()
    expect(provenanceLoginBlock(tampered)).toEqual({
      code: 'PROVENANCE_INVALID',
      message: INVALID_PROVENANCE_LOGIN_MESSAGE
    })
    const official = await setup().service.get()
    expect(provenanceLoginBlock(official)).toBeNull()
    const dev = await new ProvenanceService({
      packaged: false,
      version: '1.2.0',
      resourcesPath: path.join(os.tmpdir(), 'nonexistent')
    }).get()
    expect(dev.status).toBe('dev')
    expect(provenanceLoginBlock(dev)).toBeNull()
  })

  it('清单有效期仅作信息展示，不再作为商业授权阻断登录', () => {
    const block = provenanceLoginBlock({
      status: 'valid',
      expired: true,
      authExpires: '2026-12-19'
    })
    expect(block).toBeNull()
  })
})
