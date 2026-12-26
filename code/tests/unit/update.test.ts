import crypto from 'node:crypto'
import { spawnSync } from 'node:child_process'
import fs from 'node:fs'
import http from 'node:http'
import os from 'node:os'
import path from 'node:path'
import type { AddressInfo } from 'node:net'
import { describe, expect, it } from 'vitest'
import { SettingsService } from '@main/services/settings.service'
import { DEFAULT_UPDATE_FEED_URL, UpdateService, compareVersions, normalizeUpdateFeedUrl } from '@main/services/update.service'
import { buildApplyUpdateScript, buildUpdateHelperCommand, buildUpdateLauncherVbs } from '@main/services/update-apply.service'
import { canonicalizeUpdateManifest } from '@main/services/update-signing'

function startServer(handler: (req: http.IncomingMessage, res: http.ServerResponse) => void): Promise<{ url: string; close: () => Promise<void> }> {
  return new Promise((resolve) => {
    const server = http.createServer(handler)
    server.keepAliveTimeout = 60_000
    server.listen(0, '127.0.0.1', () => {
      const port = (server.address() as AddressInfo).port
      resolve({
        url: `http://127.0.0.1:${port}`,
        close: () =>
          new Promise<void>((r) => {
            server.close(() => r())
            server.closeAllConnections?.()
          })
      })
    })
  })
}

describe('自动更新检查与下载', () => {
  // 自动更新清单现在必须经过 Ed25519 签名校验；为本地 HTTP 夹具签 Manifest。
  const testKeys = crypto.generateKeyPairSync('ed25519')
  const TEST_PUBLIC_KEY = testKeys.publicKey.export({ type: 'spki', format: 'pem' }).toString()
  const TEST_KEY_ID = 'test-update-key'
  function signManifest(manifest: Record<string, unknown>): Record<string, unknown> {
    const value = crypto
      .sign(null, Buffer.from(canonicalizeUpdateManifest(manifest), 'utf8'), testKeys.privateKey)
      .toString('base64')
    return { ...manifest, signature: { alg: 'ed25519', keyId: TEST_KEY_ID, value } }
  }
  function signedService(settings: SettingsService, dir: string, version: string): UpdateService {
    return new UpdateService(settings, dir, version, TEST_PUBLIC_KEY, TEST_KEY_ID)
  }

  it('版本号比较正确', () => {
    expect(compareVersions('1.0.0', '1.0.0')).toBe(0)
    expect(compareVersions('v1.0.1', '1.0.0')).toBe(1)
    expect(compareVersions('1.0.0', '1.0.10')).toBe(-1)
    expect(compareVersions('1.2', '1.2.0')).toBe(0)
  })

  it('历史 GitHub 网页更新地址自动规范化为 Releases API 地址', () => {
    expect(normalizeUpdateFeedUrl('https://github.com/ydlixd/Dawnstack/releases/latest/download/update.json')).toBe(DEFAULT_UPDATE_FEED_URL)
    expect(normalizeUpdateFeedUrl('https://github.com/ydlixd/Dawnstack/releases/latest')).toBe(DEFAULT_UPDATE_FEED_URL)
    expect(normalizeUpdateFeedUrl('https://github.com/example/project/releases/latest/download/update.json')).toBe('https://api.github.com/repos/example/project/releases/latest')
    expect(normalizeUpdateFeedUrl('https://github.com/example/project/releases/latest')).toBe('https://api.github.com/repos/example/project/releases/latest')
    expect(normalizeUpdateFeedUrl('https://example.com/update.json')).toBe('https://example.com/update.json')
    expect(normalizeUpdateFeedUrl('')).toBe('')
  })

  it('默认使用 GitHub Release 更新清单地址并检查最新版本', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'qs-update-'))
    const settings = new SettingsService(dir)
    const svc = new UpdateService(settings, dir, '1.0.0')
    expect(svc.feedUrl()).toBe(DEFAULT_UPDATE_FEED_URL)
    const srv = await startServer((_req, res) => {
      res.writeHead(200, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify({ version: '1.0.0', notes: 'same' }))
    })
    try {
      const r = await svc.check(srv.url + '/update.json')
      expect(r.status).toBe('latest')
      expect(r.latestVersion).toBe('1.0.0')
    } finally {
      await srv.close()
    }
  })

  it('发现新版本并下载校验 SHA-256', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'qs-update-'))
    const settings = new SettingsService(dir)
    const payload = Buffer.from('fake-installer-binary-content')
    const sha256 = crypto.createHash('sha256').update(payload).digest('hex')
    let base = ''
    const srv = await startServer((req, res) => {
      if (req.url?.startsWith('/update.json')) {
        res.writeHead(200, { 'Content-Type': 'application/json' })
        res.end(
          JSON.stringify(
            signManifest({ version: '1.0.1', notes: '修复若干问题', url: `${base}/Dawnstack-Setup-1.0.1.exe`, sha256 })
          )
        )
      } else {
        res.writeHead(200, { 'Content-Type': 'application/octet-stream' })
        res.end(payload)
      }
    })
    base = srv.url
    try {
      const svc = signedService(settings, dir, '1.0.0')
      const r = await svc.check(base + '/update.json')
      expect(r.status).toBe('available')
      expect(r.latestVersion).toBe('1.0.1')
      expect(r.notes).toContain('修复')
      const dl = await svc.download()
      expect(dl.ok).toBe(true)
      expect(dl.path && fs.existsSync(dl.path)).toBe(true)
      expect(fs.readFileSync(dl.path!).toString()).toBe(payload.toString())
    } finally {
      await srv.close()
    }
  })

  it('公开版默认不内置更新签名公钥：未签名清单只做 SHA-256 校验，显式配置公钥后才强制验签', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'qs-update-unsigned-'))
    const settings = new SettingsService(dir)
    const payload = Buffer.from('unsigned-public-update')
    const sha256 = crypto.createHash('sha256').update(payload).digest('hex')
    let base = ''
    const srv = await startServer((req, res) => {
      if (req.url?.startsWith('/update.json')) {
        res.writeHead(200, { 'Content-Type': 'application/json' })
        res.end(JSON.stringify({ version: '1.0.1', url: `${base}/Dawnstack-Setup-1.0.1.exe`, sha256 }))
      } else {
        res.writeHead(200, { 'Content-Type': 'application/octet-stream' })
        res.end(payload)
      }
    })
    base = srv.url
    try {
      const svc = new UpdateService(settings, dir, '1.0.0')
      const r = await svc.check(base + '/update.json')
      expect(r.status).toBe('available')
      expect((await svc.download()).ok).toBe(true)
      // 配置可信公钥后，同一份未签名清单必须被拒绝，不能把签名校验静默降级。
      const strict = new UpdateService(settings, dir, '1.0.0', TEST_PUBLIC_KEY, TEST_KEY_ID)
      const rejected = await strict.check(base + '/update.json')
      expect(rejected.status).toBe('error')
      expect(rejected.message).toContain('数字签名')
    } finally {
      await srv.close()
    }
  })

  it('下载内容 SHA-256 不匹配时拒绝', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'qs-update-'))
    const settings = new SettingsService(dir)
    let base = ''
    const srv = await startServer((req, res) => {
      if (req.url?.startsWith('/update.json')) {
        res.writeHead(200, { 'Content-Type': 'application/json' })
        res.end(JSON.stringify(signManifest({ version: '1.0.2', url: `${base}/bad.exe`, sha256: 'a'.repeat(64) })))
      } else {
        res.writeHead(200)
        res.end('bad payload')
      }
    })
    base = srv.url
    try {
      const svc = signedService(settings, dir, '1.0.0')
      const r = await svc.check(base + '/update.json')
      expect(r.status).toBe('available')
      const dl = await svc.download()
      expect(dl.ok).toBe(false)
      expect(dl.message).toContain('SHA-256')
    } finally {
      await srv.close()
    }
  })

  it('兼容 GitHub Releases API 格式（自动读取 update.json 与安装包资源）', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'qs-update-gh-'))
    const settings = new SettingsService(dir)
    const payload = Buffer.from('github-release-fake-installer')
    const sha256 = crypto.createHash('sha256').update(payload).digest('hex')
    let base = ''
    const srv = await startServer((req, res) => {
      if (req.url === '/releases/latest') {
        res.writeHead(200, { 'Content-Type': 'application/json' })
        res.end(
          JSON.stringify({
            tag_name: 'v1.0.3',
            body: 'release notes',
            published_at: '2026-12-18T12:00:00Z',
            assets: [
              { name: 'update.json', url: `${base}/assets/update` },
              {
                name: 'Dawnstack-Setup-1.0.3.exe',
                url: `${base}/assets/exe`,
                browser_download_url: 'https://github.com/ydlixd/Dawnstack/releases/download/v1.0.3/Dawnstack-Setup-1.0.3.exe',
                digest: `sha256:${sha256}`
              }
            ]
          })
        )
      } else if (req.url === '/assets/update') {
        res.writeHead(200, { 'Content-Type': 'application/json' })
        res.end(
          JSON.stringify(
            signManifest({ version: '1.0.3', notes: '新版说明', sha256, publishedAt: '2026-12-18', mandatory: false })
          )
        )
      } else if (req.url === '/assets/exe') {
        res.writeHead(200, { 'Content-Type': 'application/octet-stream' })
        res.end(payload)
      } else {
        res.writeHead(404)
        res.end()
      }
    })
    base = srv.url
    try {
      const svc = signedService(settings, dir, '1.0.2')
      const r = await svc.check(base + '/releases/latest')
      expect(r.status).toBe('available')
      expect(r.latestVersion).toBe('1.0.3')
      expect(r.notes).toContain('新版说明')
      expect(r.sha256).toBe(sha256)
      expect(r.url).toBe(`${base}/assets/exe`)
      expect(r.fullUrl).toBe('https://github.com/ydlixd/Dawnstack/releases/download/v1.0.3/Dawnstack-Setup-1.0.3.exe')
      const dl = await svc.download()
      expect(dl.ok).toBe(true)
      expect(fs.readFileSync(dl.path!).toString()).toBe(payload.toString())
    } finally {
      await srv.close()
    }
  })

  it('GitHub Releases 全量包为 Windows .zip 时可识别并下载为 .zip', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'qs-update-gh-zip-'))
    const settings = new SettingsService(dir)
    const payload = Buffer.from('PK\u0003\u0004fake-windows-installer-zip')
    const sha256 = crypto.createHash('sha256').update(payload).digest('hex')
    const zipName = 'Dawnstack-1.0.3-windows-x64.zip'
    let base = ''
    const srv = await startServer((req, res) => {
      if (req.url === '/releases/latest') {
        res.writeHead(200, { 'Content-Type': 'application/json' })
        res.end(
          JSON.stringify({
            tag_name: 'v1.0.3',
            body: 'release notes',
            published_at: '2026-12-20T12:00:00Z',
            assets: [
              { name: 'update.json', url: `${base}/assets/update` },
              {
                name: zipName,
                url: `${base}/assets/zip`,
                browser_download_url: `https://github.com/ydlixd/Dawnstack/releases/download/v1.0.3/${zipName}`,
                digest: `sha256:${sha256}`
              }
            ]
          })
        )
      } else if (req.url === '/assets/update') {
        res.writeHead(200, { 'Content-Type': 'application/json' })
        res.end(
          JSON.stringify(
            signManifest({
              version: '1.0.3',
              type: 'full',
              url: `https://github.com/ydlixd/Dawnstack/releases/download/v1.0.3/${zipName}`,
              notes: '新版说明',
              sha256,
              size: payload.length,
              publishedAt: '2026-12-20',
              mandatory: false
            })
          )
        )
      } else if (req.url === '/assets/zip') {
        res.writeHead(200, { 'Content-Type': 'application/zip', 'Content-Length': String(payload.length) })
        res.end(payload)
      } else {
        res.writeHead(404)
        res.end()
      }
    })
    base = srv.url
    try {
      const svc = signedService(settings, dir, '1.0.2')
      const r = await svc.check(base + '/releases/latest')
      expect(r.status).toBe('available')
      expect(r.latestVersion).toBe('1.0.3')
      expect(r.url).toBe(`${base}/assets/zip`)
      expect(r.fullUrl).toBe(`https://github.com/ydlixd/Dawnstack/releases/download/v1.0.3/${zipName}`)
      const dl = await svc.download()
      expect(dl.ok).toBe(true)
      expect(dl.path!.toLowerCase().endsWith('.zip')).toBe(true)
      expect(fs.readFileSync(dl.path!).toString()).toBe(payload.toString())
    } finally {
      await srv.close()
    }
  })
})


describe('增量更新包', () => {
  function sha256(buf: Buffer): string {
    return crypto.createHash('sha256').update(buf).digest('hex')
  }
  const testKeys = crypto.generateKeyPairSync('ed25519')
  const TEST_PUBLIC_KEY = testKeys.publicKey.export({ type: 'spki', format: 'pem' }).toString()
  const TEST_KEY_ID = 'test-update-key'
  function signManifest(manifest: Record<string, unknown>): Record<string, unknown> {
    const value = crypto
      .sign(null, Buffer.from(canonicalizeUpdateManifest(manifest), 'utf8'), testKeys.privateKey)
      .toString('base64')
    return { ...manifest, signature: { alg: 'ed25519', keyId: TEST_KEY_ID, value } }
  }
  function makeIncrementalService(dir: string, settings: SettingsService, version: string): UpdateService {
    return new UpdateService(settings, dir, version, TEST_PUBLIC_KEY, TEST_KEY_ID)
  }

  it('解析增量更新清单并校验基线版本', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'qs-inc-'))
    const settings = new SettingsService(dir)
    const fileSha = sha256(Buffer.from('new-asar'))
    const archiveSha = sha256(Buffer.from('fake-archive'))
    let base = ''
    const srv = await startServer((req, res) => {
      if (req.url?.startsWith('/update.json')) {
        res.writeHead(200, { 'Content-Type': 'application/json' })
        res.end(
          JSON.stringify(
            signManifest({
              version: '1.0.4',
              type: 'incremental',
              fromVersion: '1.0.3',
              file: 'Dawnstack-Update-1.0.3-to-1.0.4.7z',
              url: `${base}/Dawnstack-Update-1.0.3-to-1.0.4.7z`,
              sha256: archiveSha,
              size: 10,
              fullUrl: `${base}/Dawnstack-Setup-1.0.4.exe`,
              files: [{ path: 'resources/app.asar', sha256: fileSha, size: 8 }],
              deleted: ['resources/old.txt']
            })
          )
        )
      } else {
        res.writeHead(404)
        res.end()
      }
    })
    base = srv.url
    try {
      const old = makeIncrementalService(dir, settings, '1.0.3')
      const ok = await old.check(base + '/update.json')
      expect(ok.status).toBe('available')
      expect(ok.type).toBe('incremental')
      expect(ok.fromVersion).toBe('1.0.3')
      expect(ok.files).toEqual([{ path: 'resources/app.asar', sha256: fileSha, size: 8 }])
      expect(ok.deleted).toEqual(['resources/old.txt'])
      expect(ok.file).toBe('Dawnstack-Update-1.0.3-to-1.0.4.7z')
      expect(ok.fullUrl).toBe(`${base}/Dawnstack-Setup-1.0.4.exe`)
      const mismatch = makeIncrementalService(dir, settings, '1.0.2')
      const bad = await mismatch.check(base + '/update.json')
      expect(bad.status).toBe('error')
      expect(bad.message).toContain('增量更新包仅支持从 v1.0.3')
      expect(bad.fullUrl).toBe(`${base}/Dawnstack-Setup-1.0.4.exe`)
    } finally {
      await srv.close()
    }
  })

  it('拒绝包含非法路径的增量清单', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'qs-inc-bad-'))
    const settings = new SettingsService(dir)
    let base = ''
    const srv = await startServer((_req, res) => {
      res.writeHead(200, { 'Content-Type': 'application/json' })
      res.end(
        JSON.stringify({
          version: '1.0.4',
          type: 'incremental',
          fromVersion: '1.0.3',
          url: `${base}/x.7z`,
          sha256: 'a'.repeat(64),
          files: [{ path: '../evil.txt', sha256: 'b'.repeat(64) }]
        })
      )
    })
    base = srv.url
    try {
      const svc = makeIncrementalService(dir, settings, '1.0.3')
      const r = await svc.check(base + '/update.json')
      expect(r.status).toBe('error')
      expect(r.message).toContain('非法文件路径')
    } finally {
      await srv.close()
    }
  })

  it('兼容 GitHub Releases API 的增量包附件并上报下载进度', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'qs-inc-gh-'))
    const settings = new SettingsService(dir)
    const payload = Buffer.alloc(1024 * 64, 7)
    const archiveSha = sha256(payload)
    const fileSha = sha256(Buffer.from('asar-v104'))
    let base = ''
    const srv = await startServer((req, res) => {
      if (req.url === '/releases/latest') {
        res.writeHead(200, { 'Content-Type': 'application/json' })
        res.end(
          JSON.stringify({
            tag_name: 'v1.0.4',
            published_at: '2026-12-19T00:00:00Z',
            assets: [
              { name: 'update.json', url: `${base}/assets/update` },
              { name: 'Dawnstack-Update-1.0.3-to-1.0.4.7z', url: `${base}/assets/patch`, size: payload.length }
            ]
          })
        )
      } else if (req.url === '/assets/update') {
        res.writeHead(200, { 'Content-Type': 'application/json' })
        res.end(
          JSON.stringify(
            signManifest({
              version: '1.0.4',
              type: 'incremental',
              fromVersion: '1.0.3',
              file: 'Dawnstack-Update-1.0.3-to-1.0.4.7z',
              url: 'https://github.com/ydlixd/Dawnstack/releases/download/v1.0.4/Dawnstack-Update-1.0.3-to-1.0.4.7z',
              sha256: archiveSha,
              notes: '增量更新测试',
              files: [{ path: 'resources/app.asar', sha256: fileSha }]
            })
          )
        )
      } else if (req.url === '/assets/patch') {
        res.writeHead(200, { 'Content-Type': 'application/octet-stream', 'Content-Length': String(payload.length) })
        res.end(payload)
      } else {
        res.writeHead(404)
        res.end()
      }
    })
    base = srv.url
    try {
      const svc = makeIncrementalService(dir, settings, '1.0.3')
      const r = await svc.check(base + '/releases/latest')
      expect(r.status).toBe('available')
      expect(r.type).toBe('incremental')
      expect(r.url).toBe(`${base}/assets/patch`)
      expect(r.files?.[0].path).toBe('resources/app.asar')
      const progress: number[] = []
      const dl = await svc.download({ onProgress: (p) => progress.push(p.percent) })
      expect(dl.ok).toBe(true)
      expect(dl.path).toMatch(/Dawnstack-Update-1\.0\.4\.7z$/)
      expect(progress[0]).toBe(0)
      expect(progress[progress.length - 1]).toBe(100)
    } finally {
      await srv.close()
    }
  })

  it('解压增量包并逐文件校验 SHA-256', async () => {
    const sevenZip = path.resolve(__dirname, '../../engine-bundles/7za.exe')
    if (!fs.existsSync(sevenZip)) return
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'qs-inc-prepare-'))
    const newDir = path.join(dir, 'new')
    fs.mkdirSync(path.join(newDir, 'resources'), { recursive: true })
    const content = Buffer.from('new-asar-content-1.0.4')
    fs.writeFileSync(path.join(newDir, 'resources', 'app.asar'), content)
    const archive = path.join(dir, 'Dawnstack-Update-1.0.3-to-1.0.4.7z')
    const add = spawnSync(sevenZip, ['a', '-t7z', archive, path.join('resources', 'app.asar')], { cwd: newDir, encoding: 'utf8' })
    expect(add.status).toBe(0)
    const archiveSha = sha256(fs.readFileSync(archive))
    const fileSha = sha256(content)
    const manifest = {
      version: '1.0.4',
      type: 'incremental',
      fromVersion: '1.0.3',
      url: 'http://127.0.0.1/placeholder.7z',
      sha256: archiveSha,
      files: [{ path: 'resources/app.asar', sha256: fileSha, size: content.length }],
      deleted: []
    }
    const settings = new SettingsService(dir)
    const svc = makeIncrementalService(dir, settings, '1.0.3')
    // 通过本地服务提供清单与更新包，走完整 check -> download -> prepare 流程
    let base = ''
    const srv = await startServer((req, res) => {
      if (req.url?.startsWith('/update.json')) {
        res.writeHead(200, { 'Content-Type': 'application/json' })
        res.end(JSON.stringify(signManifest({ ...manifest, url: `${base}/patch.7z` })))
      } else {
        res.writeHead(200, { 'Content-Type': 'application/octet-stream' })
        res.end(fs.readFileSync(archive))
      }
    })
    base = srv.url
    try {
      const checked = await svc.check(base + '/update.json')
      expect(checked.status).toBe('available')
      const dl = await svc.download()
      expect(dl.ok).toBe(true)
      const prepared = await svc.prepareIncremental(dl.path!, sevenZip)
      expect(prepared.ok).toBe(true)
      expect(prepared.files).toEqual(['resources/app.asar'])
      expect(fs.readFileSync(path.join(prepared.stageDir!, 'resources', 'app.asar'))).toEqual(content)
    } finally {
      await srv.close()
      fs.rmSync(dir, { recursive: true, force: true })
    }
  })

  it('拒绝未签名或被篡改的增量更新清单', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'qs-inc-sig-'))
    const settings = new SettingsService(dir)
    const baseManifest = {
      version: '1.0.4',
      type: 'incremental',
      fromVersion: '1.0.3',
      file: 'Dawnstack-Update-1.0.3-to-1.0.4.7z',
      url: 'https://example.com/Dawnstack-Update-1.0.3-to-1.0.4.7z',
      sha256: 'a'.repeat(64),
      files: [{ path: 'resources/app.asar', sha256: 'b'.repeat(64) }]
    }
    let current: Record<string, unknown> = baseManifest
    let base = ''
    const srv = await startServer((req, res) => {
      if (req.url?.startsWith('/update.json')) {
        res.writeHead(200, { 'Content-Type': 'application/json' })
        res.end(JSON.stringify(current))
      } else {
        res.writeHead(404)
        res.end()
      }
    })
    base = srv.url
    try {
      const svc = makeIncrementalService(dir, settings, '1.0.3')
      current = { ...baseManifest, url: `${base}/patch.7z` }
      const unsigned = await svc.check(base + '/update.json')
      expect(unsigned.status).toBe('error')
      expect(unsigned.message).toContain('数字签名')

      const signed = signManifest({ ...baseManifest, url: `${base}/patch.7z` })
      current = signed
      const ok = await svc.check(base + '/update.json')
      expect(ok.status).toBe('available')

      // 修改清单中的关键字段但保留原签名 → 必须拒绝
      current = { ...signed, sha256: 'c'.repeat(64) }
      const tampered = await svc.check(base + '/update.json')
      expect(tampered.status).toBe('error')
      expect(tampered.message).toContain('数字签名校验失败')

      // 使用不匹配的公钥/密钥 ID → 必须拒绝
      const wrongKeys = crypto.generateKeyPairSync('ed25519')
      const wrongPub = wrongKeys.publicKey.export({ type: 'spki', format: 'pem' }).toString()
      current = signed
      const wrongSvc = new UpdateService(settings, dir, '1.0.3', wrongPub, TEST_KEY_ID)
      const badKey = await wrongSvc.check(base + '/update.json')
      expect(badKey.status).toBe('error')
      expect(badKey.message).toContain('数字签名校验失败')
    } finally {
      await srv.close()
      fs.rmSync(dir, { recursive: true, force: true })
    }
  })

  it('分片并发下载合并完整文件，并支持 fromVersions 多基线升级', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'qs-inc-parallel-'))
    const settings = new SettingsService(dir)
    const payload = crypto.randomBytes(2 * 1024 * 1024 + 123)
    const archiveSha = sha256(payload)
    let base = ''
    let rangeRequests = 0
    const srv = await startServer((req, res) => {
      if (req.url?.startsWith('/update.json')) {
        res.writeHead(200, { 'Content-Type': 'application/json' })
        res.end(
          JSON.stringify(
            signManifest({
              version: '1.0.9',
              type: 'incremental',
              fromVersion: '1.0.7',
              fromVersions: ['1.0.7', '1.0.8'],
              file: 'Dawnstack-Update-1.0.7-to-1.0.9.7z',
              url: `${base}/patch.7z`,
              sha256: archiveSha,
              size: payload.length,
              files: [{ path: 'resources/app.asar', sha256: 'a'.repeat(64) }]
            })
          )
        )
        return
      }
      if (req.url?.startsWith('/patch.7z')) {
        const range = req.headers.range
        if (typeof range === 'string') {
          const m = /^bytes=(\d+)-(\d+)$/.exec(range)
          if (m) {
            rangeRequests += 1
            const start = Number(m[1])
            const end = Number(m[2])
            const part = payload.subarray(start, end + 1)
            res.writeHead(206, {
              'Content-Type': 'application/octet-stream',
              'Content-Range': `bytes ${start}-${end}/${payload.length}`,
              'Content-Length': String(part.length)
            })
            res.end(part)
            return
          }
        }
        res.writeHead(200, { 'Content-Type': 'application/octet-stream', 'Content-Length': String(payload.length) })
        res.end(payload)
        return
      }
      res.writeHead(404)
      res.end()
    })
    base = srv.url
    try {
      const svc = makeIncrementalService(dir, settings, '1.0.7')
      const checked = await svc.check(base + '/update.json')
      expect(checked.status).toBe('available')
      expect(checked.fromVersions).toEqual(['1.0.7', '1.0.8'])
      const progress: number[] = []
      const dl = await svc.download({ onProgress: (p) => progress.push(p.percent) })
      expect(dl.ok).toBe(true)
      expect(rangeRequests).toBeGreaterThan(1)
      expect(fs.readFileSync(dl.path!).equals(payload)).toBe(true)
      expect(progress[progress.length - 1]).toBe(100)

      // 另一兼容基线版本也可升级
      const svc8 = makeIncrementalService(dir, settings, '1.0.8')
      const checked8 = await svc8.check(base + '/update.json')
      expect(checked8.status).toBe('available')

      // 非兼容基线版本拒绝
      const svc6 = makeIncrementalService(dir, settings, '1.0.6')
      const bad = await svc6.check(base + '/update.json')
      expect(bad.status).toBe('error')
      expect(bad.message).toContain('v1.0.7 / v1.0.8')
    } finally {
      await srv.close()
      fs.rmSync(dir, { recursive: true, force: true })
    }
  })

  it('重启助手脚本可在应用退出后覆盖文件并删除废弃文件', () => {
    if (process.platform !== 'win32') return
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'qs-helper-'))
    const stageDir = path.join(dir, 'stage')
    const installRoot = path.join(dir, 'inst all', 'Dawnstack 目录')
    const logPath = path.join(dir, 'apply.log')
    fs.mkdirSync(path.join(stageDir, 'resources'), { recursive: true })
    fs.writeFileSync(path.join(stageDir, 'resources', 'app.asar'), 'NEW-ASAR')
    fs.mkdirSync(path.join(installRoot, 'resources'), { recursive: true })
    fs.writeFileSync(path.join(installRoot, 'resources', 'app.asar'), 'OLD-ASAR')
    fs.writeFileSync(path.join(installRoot, 'resources', 'old file.txt'), 'OLD')
    const scriptPath = path.join(dir, 'apply-update.ps1')
    fs.writeFileSync(
      scriptPath,
      buildApplyUpdateScript({
        waitPid: 0,
        stageDir,
        installRoot,
        files: ['resources/app.asar'],
        deleted: ['resources/old file.txt'],
        executablePath: path.join(process.env.WINDIR || 'C:\\Windows', 'System32', 'rundll32.exe'),
        logPath
      }),
      'utf8'
    )
    try {
      const run = spawnSync(
        'powershell.exe',
        ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', scriptPath],
        { encoding: 'utf8', timeout: 30000 }
      )
      expect(run.status).toBe(0)
      expect(fs.readFileSync(path.join(installRoot, 'resources', 'app.asar'), 'utf8')).toBe('NEW-ASAR')
      expect(fs.existsSync(path.join(installRoot, 'resources', 'old file.txt'))).toBe(false)
      expect(fs.existsSync(stageDir)).toBe(false)
      expect(fs.readFileSync(logPath, 'utf8')).toContain('done')
    } finally {
      fs.rmSync(dir, { recursive: true, force: true })
    }
  })

  it('生成重启应用脚本并正确转义路径', () => {
    const script = buildApplyUpdateScript({
      waitPid: 1234,
      stageDir: "C:\\Temp\\it's stage",
      installRoot: 'C:\\Users\\a b\\dawnstack',
      files: ['resources/app.asar', 'Dawnstack.exe'],
      deleted: ['resources/old file.txt'],
      executablePath: 'C:\\Users\\a b\\dawnstack\\Dawnstack.exe',
      logPath: 'C:\\Temp\\apply.log'
    })
    expect(script.charCodeAt(0)).toBe(0xfeff)
    expect(script).toContain('Wait-Process -Id 1234')
    expect(script).toContain("'C:\\Temp\\it''s stage'")
    expect(script).toContain("'resources\\app.asar'")
    expect(script).toContain("'Dawnstack.exe'")
    expect(script).toContain("'resources\\old file.txt'")
    expect(script).toContain('Start-Process -FilePath $exe')
    expect(script).toContain('RunAs')
    expect(script).toContain('-NoProfile -NonInteractive -WindowStyle Hidden -ExecutionPolicy Bypass -File')
    // 提权优先通过 GUI 子系统的 wscript 启动隐藏 PowerShell，避免控制台黑框残留
    expect(script).toContain("System32\\wscript.exe")
    expect(script).toContain('CreateObject("WScript.Shell")')
    expect(script).toContain('WriteAllText($vbs, $vbsContent')
    expect(script).toContain('sh.Run(cmd, 0, True)')
    expect(script).toContain('elevate-apply-update.vbs')
  })

  it('更新助手通过 cmd start 脱离 Electron 主进程启动', () => {
    const launch = buildUpdateHelperCommand({
      powershellPath: 'C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe',
      scriptPath: 'C:\\Users\\张 三\\AppData\\Roaming\\dawnstack\\updates\\apply-update.ps1',
      command: 'C:\\Windows\\System32\\cmd.exe'
    })
    expect(launch.command).toBe('C:\\Windows\\System32\\cmd.exe')
    // cmd /c start "" /b 才能创建不随主进程 Job 关闭而终止的独立进程
    expect(launch.args.slice(0, 6)).toEqual(['/d', '/c', 'start', '""', '/b', 'C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe'])
    expect(launch.args).toContain('-File')
    expect(launch.args[launch.args.length - 1]).toBe('C:\\Users\\张 三\\AppData\\Roaming\\dawnstack\\updates\\apply-update.ps1')
  })

  it('通过 wscript 启动器隐藏启动更新助手，不创建控制台窗口', () => {
    const launch = buildUpdateHelperCommand({
      powershellPath: 'C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe',
      scriptPath: 'C:\\Users\\张 三\\AppData\\Roaming\\dawnstack\\updates\\apply-update.ps1',
      launcherPath: 'C:\\Users\\张 三\\AppData\\Roaming\\dawnstack\\updates\\launch-update.vbs',
      command: 'C:\\Windows\\System32\\cmd.exe'
    })
    expect(launch.args.slice(0, 8)).toEqual([
      '/d',
      '/c',
      'start',
      '""',
      '/b',
      'wscript.exe',
      '//B',
      '//Nologo'
    ])
    expect(launch.args).toContain('C:\\Users\\张 三\\AppData\\Roaming\\dawnstack\\updates\\launch-update.vbs')
    const vbs = buildUpdateLauncherVbs()
    expect(vbs).toContain('CreateObject("WScript.Shell")')
    expect(vbs).toContain('WScript.Arguments(0)')
    expect(vbs).toContain('Chr(34)')
    expect(vbs).toContain('sh.Run(cmd, 0, True)')
    expect(vbs).toContain('-WindowStyle Hidden')
  })

  it('通过 cmd start 启动的更新助手能异步完成文件覆盖', async () => {
    if (process.platform !== 'win32') return
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'qs-detach-'))
    const stageDir = path.join(dir, 'stage')
    const installRoot = path.join(dir, 'insta ll')
    const logPath = path.join(dir, 'apply.log')
    const scriptPath = path.join(dir, 'apply-update.ps1')
    fs.mkdirSync(path.join(stageDir, 'resources'), { recursive: true })
    fs.writeFileSync(path.join(stageDir, 'resources', 'app.asar'), 'NEW')
    fs.mkdirSync(installRoot, { recursive: true })
    fs.writeFileSync(
      scriptPath,
      buildApplyUpdateScript({
        waitPid: 0,
        stageDir,
        installRoot,
        files: ['resources/app.asar'],
        executablePath: path.join(process.env.WINDIR || 'C:\\Windows', 'System32', 'rundll32.exe'),
        logPath
      }),
      'utf8'
    )
    try {
      // 用与主进程相同的命令启动助手：cmd start 立即返回，助手在后台完成覆盖
      const launch = buildUpdateHelperCommand({ powershellPath: 'powershell.exe', scriptPath })
      const run = spawnSync(launch.command, launch.args, { encoding: 'utf8', timeout: 30000 })
      expect(run.status).toBe(0)
      const deadline = Date.now() + 20000
      let done = false
      while (Date.now() < deadline) {
        if (
          fs.existsSync(logPath) &&
          fs.readFileSync(logPath, 'utf8').includes('done') &&
          fs.readFileSync(path.join(installRoot, 'resources', 'app.asar'), 'utf8') === 'NEW'
        ) {
          done = true
          break
        }
        await new Promise((r) => setTimeout(r, 200))
      }
      expect(done).toBe(true)
    } finally {
      fs.rmSync(dir, { recursive: true, force: true })
    }
  })

  it('通过 wscript 启动器能运行含空格的更新脚本并完成文件覆盖', async () => {
    if (process.platform !== 'win32') return
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'qs-l aunch-'))
    const workDir = path.join(dir, 'launch dir')
    const stageDir = path.join(workDir, 'stage')
    const installRoot = path.join(workDir, 'insta ll')
    const logPath = path.join(workDir, 'apply.log')
    const scriptPath = path.join(workDir, 'apply-update.ps1')
    const launcherPath = path.join(workDir, 'launch-update.vbs')
    fs.mkdirSync(path.join(stageDir, 'resources'), { recursive: true })
    fs.mkdirSync(path.join(installRoot, 'resources'), { recursive: true })
    fs.writeFileSync(path.join(stageDir, 'resources', 'app.asar'), 'NEW-VBS')
    fs.writeFileSync(
      scriptPath,
      buildApplyUpdateScript({
        waitPid: 0,
        stageDir,
        installRoot,
        files: ['resources/app.asar'],
        executablePath: path.join(process.env.WINDIR || 'C:\\Windows', 'System32', 'rundll32.exe'),
        logPath
      }),
      'utf8'
    )
    fs.writeFileSync(launcherPath, buildUpdateLauncherVbs(), 'utf8')
    try {
      const launch = buildUpdateHelperCommand({
        powershellPath: path.join(process.env.WINDIR || 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe'),
        scriptPath,
        launcherPath
      })
      const run = spawnSync(launch.command, launch.args, { encoding: 'utf8', timeout: 30000 })
      expect(run.status).toBe(0)
      const deadline = Date.now() + 20000
      let done = false
      while (Date.now() < deadline) {
        if (
          fs.existsSync(logPath) &&
          fs.readFileSync(logPath, 'utf8').includes('done') &&
          fs.readFileSync(path.join(installRoot, 'resources', 'app.asar'), 'utf8') === 'NEW-VBS'
        ) {
          done = true
          break
        }
        await new Promise((r) => setTimeout(r, 200))
      }
      expect(done).toBe(true)
    } finally {
      fs.rmSync(dir, { recursive: true, force: true })
    }
  })
})
