import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { execFileSync, execFile } from 'node:child_process'
import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  listReleaseProducts,
  ReleaseService,
  resolvePlatforms,
  type ReleaseProductEntry
} from '@main/services/release.service'

const dirs: string[] = []
afterEach(() => {
  for (const dir of dirs.splice(0)) {
    try {
      fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 })
    } catch {
      // Windows 文件句柄延迟释放时忽略清理失败
    }
  }
})

function git(cwd: string, args: string[]): string {
  return execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim()
}

function write(file: string, content: string): void {
  fs.mkdirSync(path.dirname(file), { recursive: true })
  fs.writeFileSync(file, content, 'utf8')
}

const hash = (char: string): string => char.repeat(64)
/** Windows 下 git 会返回长路径、os.tmpdir() 可能是 8.3 短路径，这里用真实路径 + 大小写无关比较。 */
const samePath = (a?: string, b?: string): boolean =>
  !!a && !!b && fs.realpathSync.native(a).toLowerCase() === fs.realpathSync.native(b).toLowerCase()

/** 建一个可发布的 Git 仓库（与 release.test.ts 的 makeRepo 同构），返回工作仓库路径。 */
function makeRepo(options: { name?: string; version?: string; product?: string } = {}): string {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dawnstack multi '))
  dirs.push(root)
  const repo = path.join(root, options.name || 'work dir')
  const bare = path.join(root, 'origin.git')
  fs.mkdirSync(repo, { recursive: true })
  fs.mkdirSync(bare, { recursive: true })
  git(repo, ['init', '-b', 'main'])
  git(repo, ['config', 'user.email', 'release-test@local'])
  git(repo, ['config', 'user.name', 'release-test'])
  const version = options.version || '1.3.4'
  write(
    path.join(repo, 'code', 'package.json'),
    JSON.stringify(
      { name: options.product || 'dawnstack', version, repository: { type: 'git', url: 'https://github.com/ydlixd/Dawnstack.git' } },
      null,
      2
    ) + '\n'
  )
  write(path.join(repo, 'README.md'), `# Dawnstack\n\n\`code/dist/Dawnstack-${version}-windows-x64.exe\`\n`)
  write(
    path.join(repo, '.gitea', 'workflows', 'release.yml'),
    'name: release\nrun: node scripts/make-incremental-update.cjs --from-versions "1.0.18"\n'
  )
  write(path.join(repo, 'scripts', 'bump-version.cjs'), '// bump\n')
  write(path.join(repo, 'scripts', 'package-windows.cjs'), '// win\n')
  write(path.join(repo, 'scripts', 'package-macos.cjs'), '// mac\n')
  write(path.join(repo, 'scripts', 'publish-github-release.cjs'), '// publish\n')
  write(path.join(repo, 'scripts', 'make-incremental-update.cjs'), '// inc\n')
  write(path.join(repo, '.gitea', 'workflows', 'release-macos.yml'), 'name: release-macos\n')
  write(path.join(repo, 'ci', 'update-baselines', 'v1.0.18-macos.json'), '{"version":"1.0.18","files":{}}\n')
  write(path.join(repo, '.dsh', 'skills', 'dawnstack-release', 'SKILL.md'), '# Release\n\n## 版本历史参考\n\n- v1.3.4：旧版本\n')
  write(path.join(repo, 'docs', 'release-notes', `v${version}.txt`), `v${version}\n`)
  git(repo, ['add', '-A'])
  git(repo, ['commit', '-m', 'chore: initial repo'])
  git(repo, ['tag', '-a', `v${version}`, '-m', `v${version}`])
  git(bare, ['init', '--bare'])
  git(repo, ['remote', 'add', 'origin', bare])
  git(repo, ['push', 'origin', 'main'])
  git(repo, ['push', 'origin', '--tags'])
  return repo
}

interface AssetOptions {
  product?: string
  platforms?: ('windows' | 'macos')[]
  scope?: 'both' | 'full' | 'incremental'
}

/** 构造发布服务返回的 Release 资产载荷；只产出被选中平台的资产。 */
function releasePayload(version: string, options: AssetOptions = {}) {
  const product = options.product || 'Dawnstack'
  const platforms = options.platforms || ['windows', 'macos']
  const scope = options.scope || 'both'
  const tag = `v${version}`
  const names: string[] = []
  if (platforms.includes('windows')) {
    if (scope !== 'incremental') {
      names.push(
        product === 'cpcm' ? 'cpcm-windows-x64.zip' : `Dawnstack-${version}-windows-x64.exe`
      )
    }
    if (scope !== 'full') names.push(`${product}-Update-1.0.18-to-${version}.7z`)
    names.push('update.json', 'SHA256SUMS.txt', 'README.txt')
  }
  if (platforms.includes('macos')) {
    if (scope !== 'incremental') names.push(`Dawnstack-${version}-macos-aarch64.dmg`)
    if (scope !== 'full') names.push(`${product}-Update-1.0.18-to-${version}-macos-aarch64.zip`)
    names.push('update-macos.json', 'SHA256SUMS-macos.txt', 'README-macos.txt')
  }
  names.push('provenance.json', 'provenance.json.sig')
  const hashes = new Map<string, string>()
  names.forEach((name, i) => hashes.set(name, hash('0123456789abcdef'[i])))
  const sums = [...hashes.entries()].map(([name, h]) => `${h}  ${name}`).join('\n') + '\n'
  return {
    sums,
    json: {
      tag_name: tag,
      name: `${product} ${tag}`,
      html_url: `https://github.com/ydlixd/Dawnstack/releases/tag/${tag}`,
      draft: false,
      assets: names.map((name) => ({
        name,
        size: name.endsWith('.exe') || name.endsWith('.zip') ? 1_700_000_000 : 1024,
        state: 'uploaded',
        digest: `sha256:${hashes.get(name)}`,
        browser_download_url: `https://downloads.example/${tag}/${name}`
      }))
    }
  }
}

/**
 * 按 tag 返回不同载荷的 fetch mock：多产品批次里每个产品发布不同版本号，
 * 必须按 tag 区分载荷；`SHA256SUMS*.txt` 请求按最近一次轮询的 tag 返回对应摘要。
 */
function fakeFetchByTag(payloadFor: (tag: string) => { sums: string; json: unknown }, notFoundTimes = 0) {
  let polls = 0
  let lastTag = ''
  return vi.fn(async (input: unknown) => {
    const url = String(input)
    if (/SHA256SUMS/.test(url)) {
      const file = (url.split('/').pop() || 'SHA256SUMS.txt').split('?')[0]
      const payload = payloadFor(lastTag)
      const line = payload.sums.split('\n').find((l) => l.trim().endsWith(file))
      const text = line ? `${line.split(/\s+/)[0]}  ${file}\n` : payload.sums
      return new Response(text, { status: 200 })
    }
    polls++
    if (polls <= notFoundTimes) return new Response('not found', { status: 404 })
    // 兼容 GitHub Releases API 的 /releases/tags/<tag> 路径与可选状态服务的 ?tag= 参数。
    const m = /[?&]tag=([^&]+)|\/releases\/tags\/([^/?#]+)/.exec(url)
    const tag = m ? decodeURIComponent(m[1] || m[2]) : lastTag
    if (tag) lastTag = tag
    return new Response(JSON.stringify(payloadFor(tag).json), {
      status: 200,
      headers: { 'Content-Type': 'application/json' }
    })
  })
}

function productEntry(id: string, name: string, repoDir: string, assetPrefix = 'Dawnstack'): ReleaseProductEntry {
  return { id, name, repoDir, assetPrefix, buildCommand: '', downloadMatch: id === 'codeguard' ? ['^cpcm-windows-x64\\.zip$'] : [] }
}

describe('多产品 / 多平台发布（需求 1 + 需求 2）', () => {
  it('不传 products 时走旧单仓库路径：不产生 batchId，记录结构保持兼容', async () => {
    const repo = makeRepo()
    const payload = releasePayload('1.3.5')
    const service = new ReleaseService(
      path.join(repo, '..', '.state-old-path'),
      { emit: () => undefined },
      {
        fetchImpl: fakeFetchByTag(() => payload) as unknown as typeof fetch,
        pollIntervalMs: 5,
        pollTimeoutMs: 4000
      }
    )
    const final = await service.run({ repoDir: repo, version: '1.3.5', scope: 'both', notes: '修复若干问题' })
    expect(final.status).toBe('success')
    expect(final.batchId).toBeUndefined()
    expect(final.productId).toBeUndefined()
    expect(final.platforms).toBeUndefined()
    expect(samePath(final.repoDir, repo)).toBe(true)
    // 提交信息仍带 Release-Scope，并追加平台与产品 trailer
    const message = git(repo, ['log', '-1', '--format=%B'])
    expect(message).toContain('Release-Scope: both')
    expect(message).toContain('Release-Platforms: windows,macos')
    expect(message).toContain('Release-Product: dawnstack')
  })

  it('多产品批内串行：生成 batchId，每条记录带 productId/productName，逐仓库发布', async () => {
    const repoA = makeRepo({ version: '1.3.4' })
    const repoB = makeRepo({ version: '2.0.9' })
    const payloadA = releasePayload('1.3.5')
    // repoB 当前版本 2.0.9 且已有 v2.0.9 标签 → 推荐下一个补丁版本 2.0.10
    const payloadB = releasePayload('2.0.10', { product: 'cpcm' })
    const stateDir = path.join(repoA, '..', '.state-multi')
    const service = new ReleaseService(
      stateDir,
      { emit: () => undefined },
      {
        fetchImpl: fakeFetchByTag((tag) => (/2\.0\.10/.test(tag) ? payloadB : payloadA)) as unknown as typeof fetch,
        pollIntervalMs: 5,
        pollTimeoutMs: 8000,
        productRegistry: [
          productEntry('dawnstack', 'Dawnstack', repoA),
          productEntry('codeguard', '码盾 CodeGuard', repoB, 'cpcm')
        ]
      }
    )
    const final = await service.run({
      version: '',
      scope: 'both',
      notes: '多产品一起发布',
      products: ['dawnstack', 'codeguard']
    })
    // run 等待整批结束，返回批次最后一条记录
    expect(final.productId).toBe('codeguard')
    const records = service.records().filter((r) => r.batchId)
    expect(records.length).toBe(2)
    expect(new Set(records.map((r) => r.batchId)).size).toBe(1)
    expect(records.map((r) => r.productId).sort()).toEqual(['codeguard', 'dawnstack'])
    expect(records.every((r) => r.status === 'success')).toBe(true)
    // 两个产品各走自己的仓库与标签
    const byProduct = new Map(records.map((r) => [r.productId, r]))
    expect(samePath(byProduct.get('dawnstack')?.repoDir, repoA)).toBe(true)
    expect(samePath(byProduct.get('codeguard')?.repoDir, repoB)).toBe(true)
    expect(byProduct.get('dawnstack')?.tag).toBe('v1.3.5')
    expect(byProduct.get('codeguard')?.tag).toBe('v2.0.10')
    // 各自仓库都要有对应的发布提交与标签
    expect(git(repoA, ['tag', '--list', 'v1.3.5'])).toBe('v1.3.5')
    expect(git(repoB, ['tag', '--list', 'v2.0.10'])).toBe('v2.0.10')
    expect(git(repoA, ['log', '-1', '--format=%B'])).toContain('Release-Product: dawnstack')
    expect(git(repoB, ['log', '-1', '--format=%B'])).toContain('Release-Product: codeguard')
    // 日志能区分产品
    expect(byProduct.get('codeguard')?.logs.some((l) => l.text.includes('码盾 CodeGuard') || l.text.includes('codeguard'))).toBe(true)
  })

  it('stopOnError 默认 true：首个产品失败即终止批次，剩余记录标记取消并写日志', async () => {
    const repoA = makeRepo({ version: '1.3.4' })
    const repoB = makeRepo({ version: '2.0.9' })
    const payloadA = releasePayload('1.3.5')
    const service = new ReleaseService(
      path.join(repoA, '..', '.state-stop'),
      { emit: () => undefined },
      {
        // 只给 A 的载荷：B 等待超时必然失败（这里用让 B 的 tag 永远没有资产来制造失败）
        fetchImpl: fakeFetchByTag((tag) => (/1\.3\.5/.test(tag) ? payloadA : { sums: '\n', json: { tag_name: tag, draft: false, assets: [] } })) as unknown as typeof fetch,
        pollIntervalMs: 5,
        pollTimeoutMs: 1200,
        productRegistry: [
          productEntry('dawnstack', 'Dawnstack', repoA),
          productEntry('codeguard', '码盾 CodeGuard', repoB, 'cpcm'),
          productEntry('third', '第三个产品', repoB, 'Dawnstack')
        ]
      }
    )
    const started = await service.start({ version: '', scope: 'both', notes: '默认 fail-fast', products: ['dawnstack', 'codeguard', 'third'] })
    expect(started.batchId).toBeTruthy()
    const results = await service.waitForBatch(started.batchId as string)
    // 第一个成功后，第二个失败 → 第三个不再执行，标记 cancelled
    expect(results.length).toBe(3)
    expect(results[0].status).toBe('success')
    expect(results[1].status).toBe('error')
    expect(results[2].status).toBe('cancelled')
    expect(results[2].logs.some((l) => l.text.includes('批次已终止'))).toBe(true)
  })

  it('stopOnError=false：记录错误后继续执行后续产品', async () => {
    const repoA = makeRepo({ version: '1.3.4' })
    const repoB = makeRepo({ version: '2.0.9' })
    const payloadA = releasePayload('1.3.5')
    // repoB 当前版本 2.0.9 且已有 v2.0.9 标签 → 推荐下一个补丁版本 2.0.10
    const payloadB = releasePayload('2.0.10', { product: 'cpcm' })
    const service = new ReleaseService(
      path.join(repoA, '..', '.state-continue'),
      { emit: () => undefined },
      {
        fetchImpl: fakeFetchByTag((tag) => (/2\.0\.10/.test(tag) ? payloadB : payloadA)) as unknown as typeof fetch,
        pollIntervalMs: 5,
        pollTimeoutMs: 6000,
        productRegistry: [
          productEntry('dawnstack', 'Dawnstack', repoA),
          // 登记表中不存在该产品的仓库路径 → 该产品启动失败，但批次继续
          productEntry('broken', '坏产品', path.join(repoA, '..', 'no-such-repo')),
          productEntry('codeguard', '码盾 CodeGuard', repoB, 'cpcm')
        ]
      }
    )
    const started = await service.start({
      version: '',
      scope: 'both',
      notes: '继续策略',
      products: ['dawnstack', 'broken', 'codeguard'],
      stopOnError: false
    })
    const results = await service.waitForBatch(started.batchId as string)
    expect(results.length).toBe(3)
    expect(results[0].status).toBe('success')
    expect(results[1].status).toBe('error')
    expect(results[1].logs.some((l) => l.text.includes('坏产品'))).toBe(true)
    expect(results[2].status).toBe('success')
    expect(results[2].productId).toBe('codeguard')
  })

  it('同一仓库 + 同一资产前缀的重复登记项只发布一次（codeguard 与 code-review-java 共用仓库）', async () => {
    const repo = makeRepo({ version: '2.0.9', product: 'cpcm' })
    const payload = releasePayload('2.0.10', { product: 'cpcm' })
    const service = new ReleaseService(
      path.join(repo, '..', '.state-dup'),
      { emit: () => undefined },
      {
        fetchImpl: fakeFetchByTag(() => payload) as unknown as typeof fetch,
        pollIntervalMs: 5,
        pollTimeoutMs: 8000,
        productRegistry: [
          productEntry('codeguard', '码盾 CodeGuard', repo, 'cpcm'),
          productEntry('code-review-java', '码盾 CodeGuard 登记项', repo, 'cpcm')
        ]
      }
    )
    const final = await service.run({
      version: '',
      scope: 'both',
      notes: '重复登记项去重',
      products: ['codeguard', 'code-review-java']
    })
    expect(final.status).toBe('success')
    const records = service.records().filter((r) => r.batchId)
    // 两个 id 指向同一仓库同一前缀，批次只应发布一次
    expect(records.length).toBe(1)
    expect(records[0].productId).toBe('codeguard')
  })

  it('多产品：登记表中不存在的产品 id 给出明确错误', async () => {
    const repo = makeRepo()
    const service = new ReleaseService(
      path.join(repo, '..', '.state-unknown'),
      { emit: () => undefined },
      { productRegistry: [productEntry('dawnstack', 'Dawnstack', repo)] }
    )
    await expect(service.start({ products: ['not-registered'] })).rejects.toThrow(/未在内置产品登记表/)
  })

  it('platforms=[windows]：macOS 资产缺失不阻塞、不告警；未选平台不参与校验', async () => {
    const repo = makeRepo()
    const payload = releasePayload('1.3.5', { platforms: ['windows'] })
    const service = new ReleaseService(
      path.join(repo, '..', '.state-win-only'),
      { emit: () => undefined },
      {
        fetchImpl: fakeFetchByTag(() => payload) as unknown as typeof fetch,
        pollIntervalMs: 5,
        pollTimeoutMs: 6000
      }
    )
    const final = await service.run({
      repoDir: repo,
      version: '1.3.5',
      scope: 'both',
      notes: '只发 Windows',
      platforms: ['windows']
    })
    expect(final.status).toBe('success')
    expect(final.platforms).toEqual(['windows'])
    expect(final.logs.some((l) => l.text.includes('未检测到 macOS 发布资产'))).toBe(false)
    expect(git(repo, ['log', '-1', '--format=%B'])).toContain('Release-Platforms: windows')
  })

  it('platforms 同时作用于增量包：仅 windows 的增量发布不因 macOS 增量资产缺失失败', async () => {
    const repo = makeRepo()
    const payload = releasePayload('1.3.5', { platforms: ['windows'], scope: 'incremental' })
    const service = new ReleaseService(
      path.join(repo, '..', '.state-win-inc'),
      { emit: () => undefined },
      {
        fetchImpl: fakeFetchByTag(() => payload) as unknown as typeof fetch,
        pollIntervalMs: 5,
        pollTimeoutMs: 6000
      }
    )
    const final = await service.run({
      repoDir: repo,
      version: '1.3.5',
      scope: 'incremental',
      notes: 'Windows 增量',
      platforms: ['windows']
    })
    expect(final.status).toBe('success')
    expect(final.scope).toBe('incremental')
    expect(final.platforms).toEqual(['windows'])
  })

  it('code-review-java（cpcm 前缀）产物按产品前缀校验通过', async () => {
    const repo = makeRepo({ version: '1.3.10', product: 'cpcm' })
    const payload = releasePayload('1.3.11', { product: 'cpcm', platforms: ['windows'], scope: 'full' })
    const service = new ReleaseService(
      path.join(repo, '..', '.state-cpcm'),
      { emit: () => undefined },
      {
        fetchImpl: fakeFetchByTag(() => payload) as unknown as typeof fetch,
        pollIntervalMs: 5,
        pollTimeoutMs: 6000,
        productRegistry: [
          {
            id: 'codeguard',
            name: '码盾 CodeGuard',
            repoDir: repo,
            assetPrefix: 'cpcm',
            buildCommand: 'python tools/build_deploy.py --zip',
            downloadMatch: ['^cpcm-windows-x64\\.zip$']
          }
        ]
      }
    )
    const final = await service.run({
      version: '1.3.11',
      scope: 'full',
      notes: '码盾全量',
      products: ['codeguard'],
      platforms: ['windows']
    })
    expect(final.status).toBe('success')
    expect(final.productId).toBe('codeguard')
    expect(final.artifacts?.some((a) => a.name === 'cpcm-windows-x64.zip')).toBe(true)
  })

  it('非法平台值抛 INVALID_INPUT', async () => {
    const repo = makeRepo()
    const service = new ReleaseService(path.join(repo, '..', '.state-invalid'), { emit: () => undefined })
    await expect(
      service.start({ repoDir: repo, version: '1.3.5', platforms: ['linux' as unknown as 'windows'] })
    ).rejects.toThrow(/不支持的发布平台/)
    await expect(
      service.start({ repoDir: repo, version: '1.3.5', platforms: ['linux' as unknown as 'windows'] })
    ).rejects.toMatchObject({ code: 'INVALID_INPUT' })
  })
})

describe('resolvePlatforms 归一化（与 scripts/release-platforms.cjs 同语义）', () => {
  it('缺省/空值返回全平台', () => {
    expect(resolvePlatforms()).toEqual(['windows', 'macos'])
    expect(resolvePlatforms(undefined)).toEqual(['windows', 'macos'])
    expect(resolvePlatforms([])).toEqual(['windows', 'macos'])
    expect(resolvePlatforms('')).toEqual(['windows', 'macos'])
  })

  it('别名归一、去重、保序', () => {
    expect(resolvePlatforms(['win', 'Windows', 'darwin'])).toEqual(['windows', 'macos'])
    expect(resolvePlatforms('macos, win32')).toEqual(['macos', 'windows'])
    expect(resolvePlatforms(['mac', 'macos'])).toEqual(['macos'])
  })

  it('非法值抛 INVALID_INPUT', () => {
    expect(() => resolvePlatforms(['linux'])).toThrowError(/不支持的发布平台/)
    try {
      resolvePlatforms(['linux'])
    } catch (e) {
      expect((e as { code?: string }).code).toBe('INVALID_INPUT')
    }
  })
})

describe('公开版内置产品登记表', () => {
  it('只内置 Dawnstack 产品，且不硬编码任何本机仓库路径', () => {
    const products = listReleaseProducts()
    const ids = products.map((p) => p.id)
    expect(ids).toEqual(['dawnstack'])
    const dawnstack = products.find((p) => p.id === 'dawnstack')
    expect(dawnstack?.assetPrefix).toBe('Dawnstack')
    expect(dawnstack?.repoDir).toBe('')
    expect(dawnstack?.downloadMatch.length).toBeGreaterThan(0)
  })

  it('原生发布驱动：CodeGuard 走自己的发布器，版本号按 VERSION 独立递增且不把 Dawnstack 版本强加给它', async () => {
    const repo = makeRepo({ version: '2.1.2' })
    write(path.join(repo, 'VERSION'), '2.1.2\n')
    git(repo, ['add', 'VERSION'])
    git(repo, ['commit', '-m', 'chore: add VERSION'])
    write(path.join(repo, 'docs', 'release-notes', 'v2.1.3.md'), '原有更新日志\n')
    git(repo, ['add', 'docs/release-notes/v2.1.3.md'])
    git(repo, ['commit', '-m', 'docs: 2.1.3 notes'])
    // 测试用的原生工具：读取服务传入的版本/说明并写一个可核对的调用记录（真实产品中是 release.py publish）。
    const tool = "const fs=require('fs');fs.writeFileSync('native-called.json',JSON.stringify({version:process.argv[1],notes:process.argv[2]}));console.log('[native] built and published v'+process.argv[1]);"
    const calls: Array<{ command: string; args: string[]; cwd?: string }> = []
    const runCommand: NonNullable<ConstructorParameters<typeof ReleaseService>[2]>['runCommand'] = (command, args, options) =>
      new Promise((resolve) => {
        if (command === process.execPath) calls.push({ command, args, cwd: options.cwd })
        execFile(command, args, { cwd: options.cwd, env: { ...process.env, ...(options.env || {}) }, encoding: 'utf8', windowsHide: true, maxBuffer: 16 * 1024 * 1024 }, (error, stdout, stderr) => {
          const code = error && typeof (error as NodeJS.ErrnoException & { code?: unknown }).code === 'number' ? Number((error as { code: number }).code) : error ? 1 : 0
          resolve({ code, stdout: String(stdout || ''), stderr: String(stderr || error?.message || '') })
        })
      })
    const product: ReleaseProductEntry = {
      ...productEntry('codeguard', '码盾 CodeGuard', repo, 'cpcm'),
      releaseDriver: 'native',
      releaseCommand: [process.execPath, '-e', tool, '{version}', '{notes}'],
      versionFile: 'VERSION'
    }
    const service = new ReleaseService(repo + '-native-state', { emit: () => undefined }, { runCommand, pollIntervalMs: 5, pollTimeoutMs: 500, productRegistry: [product] })
    const final = await service.run({ repoDir: repo, version: '9.9.9', scope: 'both', notes: '多产品批次真实发布', products: ['codeguard'], platforms: ['windows', 'macos'] })
    expect(final.status).toBe('success')
    expect(final.productId).toBe('codeguard')
    expect(final.productName).toBe('码盾 CodeGuard')
    expect(final.version).toBe('2.1.3')
    expect(final.tag).toBe('v2.1.3')
    expect(final.batchId).toBeTruthy()
    expect(final.logs.some((l) => l.text.includes('built and published v2.1.3'))).toBe(true)
    expect(final.changedFiles?.length || 0).toBeGreaterThan(0)
    const called = JSON.parse(fs.readFileSync(path.join(repo, 'native-called.json'), 'utf8'))
    expect(called).toEqual({ version: '2.1.3', notes: '多产品批次真实发布' })
    expect(calls).toHaveLength(1)
    expect(calls[0].args).toContain('2.1.3')
    expect(calls[0].cwd?.toLowerCase()).toBe(fs.realpathSync.native(repo).toLowerCase())
    // 只选 Windows/macOS 的子集时，CodeGuard 原生发布器不能悄悄忽略平台限制：明确拒绝，不产生半成品成功记录。
    const second = new ReleaseService(repo + '-native-state-2', { emit: () => undefined }, { runCommand, pollIntervalMs: 5, pollTimeoutMs: 500, productRegistry: [product] })
    await expect(second.start({ repoDir: repo, scope: 'both', products: ['codeguard'], platforms: ['windows'] })).rejects.toThrow(/暂不支持只发布所选平台/)
  }, 30000)


  it('多产品多工程目录：每个产品从自己选择的源码目录发布，记录保留目录映射且旧单目录行为不变', async () => {
    const repoA = makeRepo({ name: 'selected alpha', version: '1.3.4' })
    const repoB = makeRepo({ name: 'selected beta', version: '2.0.9' })
    const payloadA = releasePayload('1.3.5')
    const payloadB = releasePayload('2.0.10')
    const products: ReleaseProductEntry[] = [
      { ...productEntry('p1', '产品一', path.join(repoA, '..', 'unused-registry-a')), buildCommand: '' },
      { ...productEntry('p2', '产品二', path.join(repoB, '..', 'unused-registry-b')), buildCommand: '' }
    ]
    const service = new ReleaseService(
      path.join(repoA, '..', '.state-product-repos'),
      { emit: () => undefined },
      { fetchImpl: fakeFetchByTag((tag) => (/2\.0\.10/.test(tag) ? payloadB : payloadA)) as unknown as typeof fetch, pollIntervalMs: 5, pollTimeoutMs: 8000, productRegistry: products }
    )
    const productRepos = [
      { productId: 'p1', repoDir: repoA },
      { productId: 'p2', repoDir: repoB }
    ]
    const final = await service.run({ version: '', scope: 'both', notes: '多产品多源码目录一起发布', products: ['p1', 'p2'], productRepos, platforms: ['windows', 'macos'] })
    expect(final.status).toBe('success')
    const records = service.records().filter((r) => r.batchId)
    expect(records).toHaveLength(2)
    const byProduct = new Map(records.map((r) => [r.productId, r]))
    expect(samePath(byProduct.get('p1')?.repoDir, repoA)).toBe(true)
    expect(samePath(byProduct.get('p2')?.repoDir, repoB)).toBe(true)
    expect(byProduct.get('p1')?.version).toBe('1.3.5')
    expect(byProduct.get('p2')?.version).toBe('2.0.10')
    expect(byProduct.get('p1')?.repoDirs?.length).toBe(2)
    expect(byProduct.get('p2')?.repoDirs?.length).toBe(2)
    expect(byProduct.get('p1')?.productRepos?.map((x) => x.productId)).toEqual(['p1', 'p2'])
    expect(git(repoA, ['log', '-1', '--format=%B'])).toContain('Release-Product: p1')
    expect(git(repoB, ['log', '-1', '--format=%B'])).toContain('Release-Product: p2')
    expect(git(repoA, ['tag', '--list', 'v1.3.5'])).toBe('v1.3.5')
    expect(git(repoB, ['tag', '--list', 'v2.0.10'])).toBe('v2.0.10')
  }, 30000)

  it('多工程目录映射校验：不存在的目录、未选择产品对应的映射均在下发前拒绝', async () => {
    const repo = makeRepo({ name: 'validation repo', version: '1.3.4' })
    const entry: ReleaseProductEntry = { ...productEntry('p1', '产品一', path.join(repo, '..', 'unused-validation')), buildCommand: '' }
    const service = new ReleaseService(path.join(repo, '..', '.state-repo-invalid'), { emit: () => undefined }, { runCommand: undefined, pollIntervalMs: 5, pollTimeoutMs: 500, productRegistry: [entry] })
    await expect(service.start({ products: ['p1'], productRepos: [{ productId: 'p1', repoDir: path.join(repo, 'missing-dir-not-exist') }], version: '', scope: 'both' })).rejects.toThrow(/源码目录不存在/)
    await expect(service.start({ products: ['p1'], productRepos: [{ productId: 'not-selected', repoDir: repo }], version: '', scope: 'both' })).rejects.toThrow(/不在本次发布的产品列表中/)
    expect(service.records()).toHaveLength(0)
  }, 15000)

})
