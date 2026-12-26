import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { execFileSync } from 'node:child_process'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { DEFAULT_RELEASE_POLL_TIMEOUT_MS, parseGiteaRemote, ReleaseService } from '@main/services/release.service'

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

interface Fixture {
  root: string
  repo: string
  bare: string
}

function makeRepo(): Fixture {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dawnstack release '))
  dirs.push(root)
  const repo = path.join(root, 'work dir')
  const bare = path.join(root, 'origin.git')
  fs.mkdirSync(repo, { recursive: true })
  fs.mkdirSync(bare, { recursive: true })
  git(repo, ['init', '-b', 'main'])
  git(repo, ['config', 'user.email', 'release-test@local'])
  git(repo, ['config', 'user.name', 'release-test'])
  write(
    path.join(repo, 'code', 'package.json'),
    JSON.stringify({ name: 'dawnstack', version: '1.3.4', repository: { type: 'git', url: 'https://github.com/ydlixd/Dawnstack.git' } }, null, 2) + '\n'
  )
  write(path.join(repo, 'README.md'), '# Dawnstack\n\n`code/dist/Dawnstack-1.3.4-windows-x64.exe`\n')
  write(
    path.join(repo, '.gitea', 'workflows', 'release.yml'),
    'name: release\nrun: node scripts/make-incremental-update.cjs --from-versions "1.0.18,1.3.3"\n'
  )
  write(path.join(repo, 'scripts', 'bump-version.cjs'), '// bump\n')
  write(path.join(repo, 'scripts', 'package-windows.cjs'), '// package\n')
  write(path.join(repo, 'scripts', 'package-macos.cjs'), '// package mac\n')
  write(path.join(repo, 'scripts', 'publish-github-release.cjs'), '// publish\n')
  write(path.join(repo, '.gitea', 'workflows', 'release-macos.yml'), 'name: release-macos\n')
  write(path.join(repo, 'ci', 'update-baselines', 'v1.0.18-macos.json'), '{"version":"1.0.18","files":{}}\n')
  write(path.join(repo, '.dsh', 'skills', 'dawnstack-release', 'SKILL.md'), '# Release\n\n## 版本历史参考\n\n- v1.3.4：旧版本\n')
  write(path.join(repo, 'docs', 'release-notes', 'v1.3.4.txt'), 'v1.3.4\n')
  git(repo, ['add', '-A'])
  git(repo, ['commit', '-m', 'chore: initial repo'])
  git(repo, ['tag', '-a', 'v1.3.4', '-m', 'v1.3.4'])
  git(bare, ['init', '--bare'])
  git(repo, ['remote', 'add', 'origin', bare])
  git(repo, ['push', 'origin', 'main'])
  git(repo, ['push', 'origin', '--tags'])
  return { root, repo, bare }
}

const hash = (char: string): string => char.repeat(64)

function releasePayload(version: string, scope: 'both' | 'full' | 'incremental' = 'both') {
  const tag = `v${version}`
  const names = [
    ...(scope !== 'incremental' ? [`Dawnstack-${version}-windows-x64.exe`, `Dawnstack-${version}-macos-aarch64.dmg`] : []),
    ...(scope !== 'full' ? [`Dawnstack-Update-1.0.18-to-${version}.7z`, `Dawnstack-Update-1.0.18-to-${version}-macos-aarch64.zip`] : []),
    'update.json',
    'update-macos.json',
    'SHA256SUMS.txt',
    'SHA256SUMS-macos.txt',
    'README.txt',
    'README-macos.txt',
    'provenance.json',
    'provenance.json.sig',
    'dawnstack-signature.png',
    'dawnstack-server-1.0.0.jar'
  ]
  const hashes = new Map<string, string>()
  names.forEach((name, i) => hashes.set(name, hash('0123456789abcdef'[i])))
  const sums = [...hashes.entries()].map(([name, h]) => `${h}  ${name}`).join('\n') + '\n'
  return {
    sums,
    json: {
      tag_name: tag,
      name: `Dawnstack ${tag}`,
      html_url: `https://github.com/ydlixd/Dawnstack/releases/tag/${tag}`,
      draft: false,
      assets: names.map((name) => ({
        name,
        size: name.endsWith('.exe') ? 1_700_000_000 : 1024,
        state: 'uploaded',
        digest: `sha256:${hashes.get(name)}`,
        browser_download_url: name === 'SHA256SUMS.txt' ? 'https://downloads.example/SHA256SUMS.txt' : `https://downloads.example/${name}`
      }))
    }
  }
}

function fakeFetchFor(payload: { sums: string; json: unknown }, notFoundTimes = 2) {
  let polls = 0
  return vi.fn(async (input: unknown) => {
    const url = String(input)
    if (url === 'https://downloads.example/SHA256SUMS.txt') return new Response(payload.sums, { status: 200 })
    polls++
    if (polls <= notFoundTimes) return new Response('not found', { status: 404 })
    return new Response(JSON.stringify(payload.json), { status: 200, headers: { 'Content-Type': 'application/json' } })
  })
}

describe('发布版本服务（Git 仓库 → 标签 → 更新服务）', () => {
  it('检查仓库并推荐下一个版本号，识别脏工作区', async () => {
    const { repo } = makeRepo()
    const service = new ReleaseService(path.join(repo, '..', '.state'), { emit: () => undefined })
    const info = await service.inspect(repo)
    expect(info.isGit).toBe(true)
    expect(info.branch).toBe('main')
    expect(info.packageVersion).toBe('1.3.4')
    expect(info.latestTag).toBe('v1.3.4')
    expect(info.suggestedVersion).toBe('1.3.5')
    expect(info.targetRepo).toBe('ydlixd/Dawnstack')
    expect(info.problems).toEqual([])
    expect(info.existingNotes).toBe('')
    expect(info.suggestedNotes).toContain('v1.3.5')
    fs.writeFileSync(path.join(repo, 'README.md'), 'dirty', 'utf8')
    const dirty = await service.inspect(repo)
    expect(dirty.dirtyCount).toBe(1)
    expect(dirty.problems.join()).toContain('未提交')
  })

  it('一键发布 both：更新版本/说明/基线、提交推送标签、等待 CI 并校验资产摘要', async () => {
    const { repo, bare } = makeRepo()
    const events: string[] = []
    const bus = { emit: vi.fn((_channel: string, payload: unknown) => events.push((payload as { stage: string }).stage)) }
    const payload = releasePayload('1.3.5', 'both')
    const fetchImpl = fakeFetchFor(payload, 2)
    const service = new ReleaseService(path.join(repo, '..', '.state'), bus, {
      fetchImpl: fetchImpl as unknown as typeof fetch,
      pollIntervalMs: 5,
      pollTimeoutMs: 4000
    })
    const progress: number[] = []
    const final = await service.run(
      { repoDir: repo, version: '', scope: 'both', notes: '修复若干问题\n优化体验' },
      (rec) => progress.push(rec.progress)
    )
    expect(final.status).toBe('success')
    expect(final.progress).toBe(100)
    expect(final.stage).toBe('done')
    expect(final.releaseUrl).toContain('v1.3.5')
    expect(final.scope).toBe('both')
    expect(final.artifacts?.some((a) => a.name === 'Dawnstack-Update-1.0.18-to-1.3.5.7z')).toBe(true)
    expect(final.artifacts?.find((a) => a.name === 'Dawnstack-1.3.5-windows-x64.exe')?.digest).toBe(hash('0'))
    expect(progress.at(-1)).toBe(100)
    expect(events).toEqual(expect.arrayContaining(['ci', 'verify', 'done']))
    expect(final.logs.some((l) => l.text.includes('SHA256SUMS.txt 核对通过'))).toBe(true)
    const polledUrls = fetchImpl.mock.calls.map((c) => String(c[0]))
    expect(polledUrls).toContain('https://api.github.com/repos/ydlixd/Dawnstack/releases/tags/v1.3.5')
    expect(polledUrls.some((u) => u.includes('/api/release-status'))).toBe(false)

    expect(JSON.parse(fs.readFileSync(path.join(repo, 'code', 'package.json'), 'utf8')).version).toBe('1.3.5')
    expect(fs.readFileSync(path.join(repo, 'README.md'), 'utf8')).toContain('Dawnstack-1.3.5-windows-x64.exe')
    expect(fs.readFileSync(path.join(repo, '.gitea', 'workflows', 'release.yml'), 'utf8')).toContain('"1.0.18,1.3.3,1.3.4"')
    expect(fs.readFileSync(path.join(repo, '.dsh', 'skills', 'dawnstack-release', 'SKILL.md'), 'utf8')).toContain('- v1.3.5：修复若干问题')
    expect(fs.readFileSync(path.join(repo, 'docs', 'release-notes', 'v1.3.5.txt'), 'utf8')).toBe('修复若干问题\n优化体验\n')
    const commitMessage = git(repo, ['log', '-1', '--format=%B'])
    expect(commitMessage).toContain('release: 准备 v1.3.5 发布')
    expect(commitMessage).toContain('Release-Scope: both')
    expect(git(repo, ['status', '--porcelain'])).toBe('')
    expect(git(repo, ['rev-parse', 'v1.3.5^{commit}'])).toBe(git(repo, ['rev-parse', 'HEAD']))
    expect(git(bare, ['rev-parse', 'refs/tags/v1.3.5^{commit}'])).toBe(git(repo, ['rev-parse', 'HEAD']))
    expect(git(bare, ['rev-parse', 'refs/heads/main'])).toBe(git(repo, ['rev-parse', 'HEAD']))

    const reloaded = new ReleaseService(path.join(repo, '..', '.state'), { emit: () => undefined })
    expect(reloaded.records()[0]).toMatchObject({ version: '1.3.5', status: 'success', progress: 100 })
  })

  it.each(['full', 'incremental'] as const)('%s 范围要求对应资产且提交带 Release-Scope', async (scope) => {
    const { repo } = makeRepo()
    const service = new ReleaseService(path.join(repo, '..', '.state'), { emit: () => undefined }, {
      fetchImpl: fakeFetchFor(releasePayload('1.3.5', scope), 0) as unknown as typeof fetch,
      pollIntervalMs: 5,
      pollTimeoutMs: 3000
    })
    const final = await service.run({ repoDir: repo, version: '1.3.5', scope })
    expect(final.status).toBe('success')
    expect(git(repo, ['log', '-1', '--format=%B'])).toContain(`Release-Scope: ${scope}`)
    if (scope === 'full') expect(final.artifacts?.some((a) => /Update-/.test(a.name))).toBe(false)
    else expect(final.artifacts?.some((a) => /Update-/.test(a.name))).toBe(true)
  })

  it('上次发布在提交前失败、工作区已是目标版本时，仍强制提交被忽略的新发布说明而非生成空提交', async () => {
    const { repo, bare } = makeRepo()
    const notes = 'Dawnstack v1.3.5 发布说明\n\n更新内容\n- 修复发布说明漏交'
    // 模拟本地 docs 被排除在 Git 之外的开发机 / 发布机。
    write(path.join(repo, '.git', 'info', 'exclude'), '/docs/*\n')
    // 模拟上一次失败发布已经写好了除发布说明外的全部准备文件，并被人工提交。
    const pkgPath = path.join(repo, 'code', 'package.json')
    const pkg = JSON.parse(fs.readFileSync(pkgPath, 'utf8')) as Record<string, unknown>
    pkg.version = '1.3.5'
    write(pkgPath, JSON.stringify(pkg, null, 2) + '\n')
    write(path.join(repo, 'README.md'), '# Dawnstack\n\n`code/dist/Dawnstack-1.3.5-windows-x64.exe`\n')
    write(
      path.join(repo, '.gitea', 'workflows', 'release.yml'),
      'name: release\nrun: node scripts/make-incremental-update.cjs --from-versions "1.0.18,1.3.3,1.3.4"\n'
    )
    write(path.join(repo, '.dsh', 'skills', 'dawnstack-release', 'SKILL.md'), '# Release\n\n## 版本历史参考\n\n- v1.3.5：Dawnstack v1.3.5 发布说明\n- v1.3.4：旧版本\n')
    git(repo, ['add', 'code/package.json', 'README.md', '.gitea/workflows/release.yml', '.dsh/skills/dawnstack-release/SKILL.md'])
    git(repo, ['commit', '-m', '1111'])
    write(path.join(repo, 'docs', 'release-notes', 'v1.3.5.txt'), notes + '\n')
    expect(git(repo, ['status', '--porcelain'])).toBe('')
    expect(git(repo, ['ls-files', 'docs/release-notes/v1.3.5.txt'])).toBe('')
    const beforeHead = git(repo, ['rev-parse', 'HEAD'])
    const service = new ReleaseService(path.join(repo, '..', '.state'), { emit: () => undefined }, {
      fetchImpl: fakeFetchFor(releasePayload('1.3.5', 'both'), 0) as unknown as typeof fetch,
      pollIntervalMs: 5,
      pollTimeoutMs: 4000
    })
    const final = await service.run({ repoDir: repo, version: '1.3.5', scope: 'both', notes })
    expect(final.status).toBe('success')
    expect(final.changedFiles).toHaveLength(1)
    expect(final.changedFiles?.[0].replace(/\\/g, '/').endsWith('docs/release-notes/v1.3.5.txt')).toBe(true)
    const head = git(repo, ['rev-parse', 'HEAD'])
    expect(head).not.toBe(beforeHead)
    // 提交必须包含文件改动，不能是空提交，且发布说明已进入远端 main 与标签。
    expect(git(repo, ['diff', '--stat', `${beforeHead}..${head}`])).toContain('docs/release-notes/v1.3.5.txt')
    expect(git(repo, ['show', `${head}:docs/release-notes/v1.3.5.txt`])).toContain('修复发布说明漏交')
    expect(git(repo, ['rev-parse', 'v1.3.5^{commit}'])).toBe(head)
    expect(git(bare, ['rev-parse', 'refs/tags/v1.3.5^{commit}'])).toBe(head)
    expect(git(bare, ['rev-parse', 'refs/heads/main'])).toBe(head)
  })

  it('发布范围不完整（例如 both 缺少增量包）时等待超时并标记失败，不误报成功', async () => {
    const { repo } = makeRepo()
    const service = new ReleaseService(path.join(repo, '..', '.state'), { emit: () => undefined }, {
      fetchImpl: fakeFetchFor(releasePayload('1.3.5', 'full'), 0) as unknown as typeof fetch,
      pollIntervalMs: 5,
      pollTimeoutMs: 120
    })
    const final = await service.run({ repoDir: repo, version: '1.3.5', scope: 'both' })
    expect(final.status).toBe('error')
    expect(final.error).toContain('等待发布完成超时')
    expect(final.stage).toBe('failed')
  })

  it('未配置 macOS runner 时，Windows 全量+增量资产齐全仍可完成并记录警告', async () => {
    const { repo } = makeRepo()
    const payload = releasePayload('1.3.5', 'both')
    payload.json.assets = payload.json.assets.filter((a) => !/macos/i.test(a.name))
    const service = new ReleaseService(path.join(repo, '..', '.state-windows-only'), { emit: () => undefined }, {
      fetchImpl: fakeFetchFor(payload, 0) as unknown as typeof fetch,
      pollIntervalMs: 5,
      pollTimeoutMs: 3000
    })
    const final = await service.run({ repoDir: repo, version: '1.3.5', scope: 'both' })
    expect(final.status).toBe('success')
    expect(final.logs.some((l) => l.text.includes('未检测到 macOS 发布资产'))).toBe(true)
  })

  it('工作区不干净、标签已存在或分支不对时拒绝启动', async () => {
    const { repo } = makeRepo()
    const service = new ReleaseService(path.join(repo, '..', '.state'), { emit: () => undefined }, {
      fetchImpl: fakeFetchFor(releasePayload('1.3.5'), 0) as unknown as typeof fetch
    })
    await expect(service.start({ repoDir: repo, version: '1.3.4', scope: 'both' })).rejects.toThrow(/标签 v1.3.4 已存在/)
    fs.writeFileSync(path.join(repo, 'README.md'), 'dirty', 'utf8')
    await expect(service.start({ repoDir: repo, version: '1.3.5', scope: 'both' })).rejects.toThrow(/未提交改动/)
    fs.writeFileSync(path.join(repo, 'README.md'), '# Dawnstack\n\n`code/dist/Dawnstack-1.3.4-windows-x64.exe`\n', 'utf8')
    git(repo, ['checkout', '-b', 'feature'])
    await expect(service.start({ repoDir: repo, version: '1.3.5', scope: 'both' })).rejects.toThrow(/必须在 main 分支/)
  })

  it('历史发布记录从发布服务读取并缓存，失败时回退缓存', async () => {
    const { repo } = makeRepo()
    const payload = releasePayload('1.3.5', 'both').json
    const fetchImpl = vi.fn(async () => new Response(JSON.stringify([payload]), { status: 200 }))
    const service = new ReleaseService(path.join(repo, '..', '.state'), { emit: () => undefined }, {
      fetchImpl: fetchImpl as unknown as typeof fetch
    })
    const result = await service.history()
    expect(result.remote).toHaveLength(1)
    expect(result.remote[0].tag).toBe('v1.3.5')
    expect(result.remote[0].assets.length).toBeGreaterThan(4)
    expect(fetchImpl).toHaveBeenCalledTimes(1)
    await service.history()
    expect(fetchImpl).toHaveBeenCalledTimes(1)

    const broken = new ReleaseService(path.join(repo, '..', '.state'), { emit: () => undefined }, {
      fetchImpl: vi.fn(async () => new Response('down', { status: 500 })) as unknown as typeof fetch
    })
    const fallback = await broken.history(true)
    expect(fallback.remoteError).toContain('读取历史发布记录失败')
    expect(fallback.remote[0].tag).toBe('v1.3.5')
  })

  it('历史记录默认匿名读取公开 GitHub Releases API', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dawnstack-status-history-'))
    dirs.push(dir)
    const fetchImpl = vi.fn(async (_input: unknown) =>
      new Response(
        JSON.stringify({
          releases: [
            {
              tag: 'v1.3.5',
              name: 'Dawnstack v1.3.5',
              publishedAt: '2026-12-20T08:00:00Z',
              notes: 'release notes',
              assets: [{ name: 'Dawnstack-1.3.5-windows-x64.exe', size: 100, download: '/dl/v1.3.5/Dawnstack-1.3.5-windows-x64.exe' }]
            }
          ]
        }),
        { status: 200 }
      )
    )
    const service = new ReleaseService(dir, { emit: () => undefined }, { fetchImpl: fetchImpl as unknown as typeof fetch })
    const result = await service.history(true)
    expect(result.remote[0].tag).toBe('v1.3.5')
    expect(result.remote[0].version).toBe('1.3.5')
    expect(result.remote[0].assets[0].name).toContain('Dawnstack-1.3.5')
    expect(String(fetchImpl.mock.calls[0][0])).toBe('https://api.github.com/repos/ydlixd/Dawnstack/releases?per_page=30')
  })

  it.each(['interrupted', 'error'] as const)('应用重启后若发布实际已成功，打开发布记录会自动把 %s 任务同步为成功', async (failedStatus) => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dawnstack-reconcile-'))
    dirs.push(dir)
    const payload = releasePayload('1.3.5', 'both').json
    fs.writeFileSync(
      path.join(dir, 'release-runs.json'),
      JSON.stringify({
        repoDir: '',
        targetRepo: 'ydlixd/Dawnstack',
        remote: [],
        remoteFetchedAt: 0,
        records: [
          {
            id: 'rel_interrupted',
            version: '1.3.5',
            tag: 'v1.3.5',
            repoDir: 'D:\\repo',
            branch: 'main',
            targetRepo: 'ydlixd/Dawnstack',
            scope: 'both',
            status: failedStatus,
            stage: 'failed',
            progress: 66,
            message: '应用退出导致发布任务中断',
            error: '应用退出导致发布任务中断',
            logs: [],
            startedAt: Date.now() - 60_000
          }
        ]
      }),
      'utf8'
    )
    const fetchImpl = vi.fn(async (input: unknown) => {
      const url = String(input)
      if (url.includes('/releases/tags/')) return new Response(JSON.stringify(payload), { status: 200 })
      if (url.includes('/releases?per_page=')) return new Response(JSON.stringify([]), { status: 200 })
      throw new Error('unexpected ' + url)
    })
    const service = new ReleaseService(dir, { emit: () => undefined }, { fetchImpl: fetchImpl as unknown as typeof fetch })
    const result = await service.history()
    let record = result.records.find((r) => r.id === 'rel_interrupted')
    for (let i = 0; i < 100 && record?.status !== 'success'; i++) {
      await new Promise((resolve) => setTimeout(resolve, 10))
      record = service.records().find((r) => r.id === 'rel_interrupted')
    }
    expect(record?.status).toBe('success')
    expect(record?.progress).toBe(100)
    expect(record?.stage).toBe('done')
    expect(record?.releaseUrl).toContain('/releases/tag/v1.3.5')
    expect(record?.artifacts?.some((a) => a.name.includes('Update-'))).toBe(true)
  })

  it('已推送标签却卡在等待状态的任务，history 按服务端完整资产校正为成功并清理挂起记录', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dawnstack-reconcile-active-'))
    dirs.push(dir)
    const payload = releasePayload('1.3.5', 'both').json
    fs.writeFileSync(
      path.join(dir, 'release-runs.json'),
      JSON.stringify({
        repoDir: '',
        targetRepo: 'ydlixd/Dawnstack',
        remote: [],
        remoteFetchedAt: 0,
        records: [
          {
            id: 'rel_waiting',
            version: '1.3.5',
            tag: 'v1.3.5',
            repoDir: 'D:\\repo',
            branch: 'main',
            targetRepo: 'ydlixd/Dawnstack',
            scope: 'both',
            status: 'paused',
            stage: 'publish',
            progress: 80,
            message: '发布记录已创建，正在上传资产（9/9）',
            logs: [{ at: Date.now() - 120_000, level: 'info', text: '发布记录已创建，正在上传资产（9/9）' }],
            startedAt: Date.now() - 180_000,
            afterPush: true,
            pausedAt: Date.now() - 10_000
          }
        ]
      }),
      'utf8'
    )
    const fetchImpl = vi.fn(async (input: unknown) => {
      const url = String(input)
      if (url.includes('/releases/tags/')) return new Response(JSON.stringify(payload), { status: 200 })
      if (url.includes('/releases?per_page=')) return new Response(JSON.stringify([]), { status: 200 })
      throw new Error('unexpected ' + url)
    })
    const service = new ReleaseService(dir, { emit: () => undefined }, { fetchImpl: fetchImpl as unknown as typeof fetch })
    expect(service.records()[0].status).toBe('paused')
    const result = await service.history()
    const record = result.records.find((r) => r.id === 'rel_waiting')
    expect(record?.status).toBe('success')
    expect(record?.stage).toBe('done')
    expect(record?.progress).toBe(100)
    expect(record?.finishedAt).toBeGreaterThan(0)
    expect(record?.pausedAt).toBeUndefined()
    expect(record?.error).toBeUndefined()
    expect(record?.logs.some((l) => l.text.includes('发布服务已完成全部资产'))).toBe(true)
    expect(record?.logs.at(-1)?.text).toContain('发布完成')
    expect(record?.artifacts?.some((a) => a.name.includes('Update-'))).toBe(true)
    expect(service.activeRecord()).toBeNull()
    // 再次查询保持幂等，不重复追加“发布完成”。
    const again = await service.history()
    expect(again.records.find((r) => r.id === 'rel_waiting')?.logs.filter((l) => l.text.includes('发布完成')).length).toBe(1)
  })

  it('执行失败后记录错误状态，并可正常开始下一次发布', async () => {
    const { repo } = makeRepo()
    // 首轮等待超时失败
    const first = new ReleaseService(path.join(repo, '..', '.state'), { emit: () => undefined }, {
      fetchImpl: fakeFetchFor({ sums: '', json: {} }, 999) as unknown as typeof fetch,
      pollIntervalMs: 5,
      pollTimeoutMs: 60
    })
    const failed = await first.run({ repoDir: repo, version: '1.3.5', scope: 'full', notes: 'change' })
    expect(failed.status).toBe('error')
    // 仓库已包含 v1.3.5 标签，第二轮应拒绝重复版本；换成下一版本可继续
    const second = new ReleaseService(path.join(repo, '..', '.state'), { emit: () => undefined }, {
      fetchImpl: fakeFetchFor(releasePayload('1.3.6', 'full'), 0) as unknown as typeof fetch,
      pollIntervalMs: 5,
      pollTimeoutMs: 3000
    })
    const ok = await second.run({ repoDir: repo, scope: 'full' })
    expect(ok.status).toBe('success')
    expect(ok.version).toBe('1.3.6')
  })

  it('发布等待期间可暂停并继续，暂停时间不计入发布超时', async () => {
    const { repo } = makeRepo()
    const payload = releasePayload('1.3.5', 'both')
    let polls = 0
    const fetchImpl = vi.fn(async (input: unknown) => {
      const url = String(input)
      if (url.includes('/releases/tags/')) {
        polls++
        if (polls < 6) return new Response('not found', { status: 404 })
        return new Response(JSON.stringify(payload.json), { status: 200 })
      }
      if (url.includes('SHA256SUMS.txt')) return new Response(payload.sums, { status: 200 })
      return new Response('{}', { status: 200 })
    })
    const service = new ReleaseService(path.join(repo, '..', '.state-pause'), { emit: () => undefined }, {
      fetchImpl: fetchImpl as unknown as typeof fetch,
      pollIntervalMs: 10,
      pollTimeoutMs: 120
    })
    const started = await service.start({ repoDir: repo, version: '1.3.5', scope: 'both', notes: '暂停续传测试' })
    for (let i = 0; i < 200; i++) {
      if (service.records().find((r) => r.id === started.id)?.stage === 'ci') break
      await new Promise((resolve) => setTimeout(resolve, 10))
    }
    expect(service.pause(started.id).ok).toBe(true)
    expect(service.records().find((r) => r.id === started.id)?.status).toBe('paused')
    const pollsAtPause = polls
    // 暂停时间超过 pollTimeoutMs，任务不应超时，也不应继续轮询。
    await new Promise((resolve) => setTimeout(resolve, 260))
    expect(service.records().find((r) => r.id === started.id)?.status).toBe('paused')
    expect(polls).toBeLessThanOrEqual(pollsAtPause + 1)
    expect(service.resume(started.id).ok).toBe(true)
    const final = await service.waitFor(started.id)
    expect(final.status).toBe('success')
    expect(final.progress).toBe(100)
    expect(final.logs.some((l) => l.text.includes('用户暂停了发布'))).toBe(true)
    expect(final.logs.some((l) => l.text.includes('用户继续发布任务'))).toBe(true)
  })

  it('标签已推送后仍可取消本机发布等待，状态标记为已取消', async () => {
    const { repo } = makeRepo()
    const service = new ReleaseService(path.join(repo, '..', '.state-cancel'), { emit: () => undefined }, {
      fetchImpl: fakeFetchFor({ sums: '', json: {} }, 999) as unknown as typeof fetch,
      pollIntervalMs: 10,
      pollTimeoutMs: 3000
    })
    const started = await service.start({ repoDir: repo, version: '1.3.5', scope: 'both', notes: '取消测试' })
    // 必须等标签真正推送完成（afterPush 置位）再取消，否则断言的是“推送前取消”这条不同分支。
    // 全量测试并发运行时 git 子进程可能变慢，固定 2 秒的轮询会偶发提前退出，这里改为带截止时间的条件等待。
    const deadline = Date.now() + 20_000
    while (Date.now() < deadline) {
      if (service.records().find((r) => r.id === started.id)?.afterPush === true) break
      await new Promise((resolve) => setTimeout(resolve, 20))
    }
    expect(service.records().find((r) => r.id === started.id)?.afterPush).toBe(true)
    const result = service.cancel(started.id)
    expect(result.ok).toBe(true)
    const final = await service.waitFor(started.id)
    expect(final.status).toBe('cancelled')
    expect(final.message).toContain('已取消')
    expect(final.message).toContain('远端构建可能继续')
  })

  it('应用重新登录/重启后自动接上已推送标签的发布等待（续传）', async () => {
    const { repo } = makeRepo()
    const dir = path.join(repo, '..', '.state-resume')
    fs.mkdirSync(dir, { recursive: true })
    fs.writeFileSync(
      path.join(dir, 'release-runs.json'),
      JSON.stringify({
        repoDir: repo,
        targetRepo: 'ydlixd/Dawnstack',
        remote: [],
        remoteFetchedAt: 0,
        records: [
          {
            id: 'rel_resume',
            version: '1.3.5',
            tag: 'v1.3.5',
            repoDir: repo,
            branch: 'main',
            targetRepo: 'ydlixd/Dawnstack',
            scope: 'both',
            status: 'running',
            stage: 'ci',
            progress: 50,
            message: '已推送标签 v1.3.5，等待发布服务构建',
            logs: [],
            startedAt: Date.now() - 60_000,
            afterPush: true,
            releaseNotes: '续传测试'
          }
        ]
      }),
      'utf8'
    )
    const service = new ReleaseService(dir, { emit: () => undefined }, {
      fetchImpl: fakeFetchFor(releasePayload('1.3.5', 'both'), 1) as unknown as typeof fetch,
      pollIntervalMs: 5,
      pollTimeoutMs: 3000
    })
    let final = service.records()[0]
    for (let i = 0; i < 300 && final.status !== 'success' && final.status !== 'error'; i++) {
      await new Promise((resolve) => setTimeout(resolve, 10))
      final = service.records()[0]
    }
    expect(final.status).toBe('success')
    expect(final.progress).toBe(100)
    expect(final.logs.some((l) => l.text.includes('自动续传'))).toBe(true)
  })

  it('默认等待发布上限提升到 120 分钟，并可从 origin 解析 Gitea 仓库', () => {
    expect(DEFAULT_RELEASE_POLL_TIMEOUT_MS).toBe(120 * 60_000)
  expect(parseGiteaRemote('https://gitea.example.test/gitadmin/dawnstack.git')).toEqual({
    apiBase: 'https://gitea.example.test',
      owner: 'gitadmin',
      repo: 'dawnstack'
    })
    expect(parseGiteaRemote('git@localhost:gitadmin/dawnstack.git')).toEqual({
      apiBase: 'https://localhost',
      owner: 'gitadmin',
      repo: 'dawnstack'
    })
    expect(parseGiteaRemote('D:/tmp/origin.git')).toBeNull()
  })

  it('CI 主发布流水线失败时立即报错并给出 Actions 链接，不再空等到超时', async () => {
    const { repo, bare } = makeRepo()
  git(repo, ['remote', 'set-url', 'origin', 'https://gitea.example.test/gitadmin/dawnstack.git'])
    // 查询 origin 地址用于识别 Gitea；实际推送仍走本地裸仓库，避免测试访问网络。
    git(repo, ['remote', 'set-url', '--push', 'origin', bare])
  const taskUrl = 'https://gitea.example.test/gitadmin/dawnstack/actions/runs/170'
    const fetchImpl = vi.fn(async (input: unknown) => {
      const url = String(input)
      if (url.includes('/actions/tasks')) {
        return new Response(
          JSON.stringify({
            total_count: 2,
            workflow_runs: [
              { id: 1, name: 'release', status: 'failure', head_branch: 'v1.3.5', workflow_id: 'release.yml', url: taskUrl },
              // macOS runner 缺失时该任务一直处于 waiting，不应被当作失败。
              { id: 2, name: 'release-macos', status: 'waiting', head_branch: 'v1.3.5', workflow_id: 'release-macos.yml' }
            ]
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } }
        )
      }
      return new Response('not found', { status: 404 })
    })
    const service = new ReleaseService(path.join(repo, '..', '.state-ci-failed'), { emit: () => undefined }, {
      fetchImpl: fetchImpl as unknown as typeof fetch,
      pollIntervalMs: 5,
      pollTimeoutMs: 60 * 60_000
    })
    const t0 = Date.now()
    const final = await service.run({ repoDir: repo, version: '1.3.5', scope: 'both' })
    expect(Date.now() - t0).toBeLessThan(30_000)
    expect(final.status).toBe('error')
    expect(final.error).toContain('CI 发布流水线任务 release 执行失败')
    expect(final.error).toContain(taskUrl)
    expect(final.logs.some((l) => l.text.includes('Actions 日志'))).toBe(true)
    expect(final.logs.some((l) => l.text.includes('等待发布完成超时'))).toBe(false)
  })

  it('CI 仍在运行时继续等待，不误报失败，资产齐全后成功', async () => {
    const { repo, bare } = makeRepo()
  git(repo, ['remote', 'set-url', 'origin', 'https://gitea.example.test/gitadmin/dawnstack.git'])
    git(repo, ['remote', 'set-url', '--push', 'origin', bare])
    const payload = releasePayload('1.3.5', 'both')
    let polls = 0
    const fetchImpl = vi.fn(async (input: unknown) => {
      const url = String(input)
      if (url === 'https://downloads.example/SHA256SUMS.txt') return new Response(payload.sums, { status: 200 })
      if (url.includes('/actions/tasks')) {
        return new Response(
          JSON.stringify({
            workflow_runs: [
              { id: 1, name: 'release', status: polls < 3 ? 'running' : 'success', head_branch: 'v1.3.5', workflow_id: 'release.yml' }
            ]
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } }
        )
      }
      polls++
      if (polls < 3) return new Response('not found', { status: 404 })
      return new Response(JSON.stringify(payload.json), { status: 200, headers: { 'Content-Type': 'application/json' } })
    })
    const service = new ReleaseService(path.join(repo, '..', '.state-ci-running'), { emit: () => undefined }, {
      fetchImpl: fetchImpl as unknown as typeof fetch,
      pollIntervalMs: 5,
      pollTimeoutMs: 60_000
    })
    const final = await service.run({ repoDir: repo, version: '1.3.5', scope: 'both' })
    expect(final.status).toBe('success')
    expect(final.progress).toBe(100)
    expect(final.logs.some((l) => l.text.includes('CI 发布流水线任务'))).toBe(false)
  })

  it('失败但已推送标签的记录可重新检查发布结果，Release 已出现时恢复成功', async () => {
    const { repo } = makeRepo()
    const dir = path.join(repo, '..', '.state-recheck')
    fs.mkdirSync(dir, { recursive: true })
    fs.writeFileSync(
      path.join(dir, 'release-runs.json'),
      JSON.stringify({
        repoDir: repo,
        targetRepo: 'ydlixd/Dawnstack',
        remote: [],
        remoteFetchedAt: 0,
        records: [
          {
            id: 'rel_recheck',
            version: '1.3.5',
            tag: 'v1.3.5',
            repoDir: repo,
            branch: 'main',
            targetRepo: 'ydlixd/Dawnstack',
            scope: 'both',
            status: 'error',
            stage: 'failed',
            progress: 66,
            message: '发布失败：等待发布完成超时（30 分钟）：发布服务尚未生成 Release。',
            error: '等待发布完成超时（30 分钟）：发布服务尚未生成 Release。',
            logs: [],
            startedAt: Date.now() - 40 * 60_000,
            finishedAt: Date.now() - 10 * 60_000,
            afterPush: true,
            commit: 'c4e8abe'
          }
        ]
      }),
      'utf8'
    )
    const service = new ReleaseService(dir, { emit: () => undefined }, {
      fetchImpl: fakeFetchFor(releasePayload('1.3.5', 'both'), 0) as unknown as typeof fetch,
      pollIntervalMs: 5,
      pollTimeoutMs: 3000
    })
    expect(service.records()[0].status).toBe('error')
    expect(service.resume('rel_recheck').ok).toBe(true)
    let final = service.records()[0]
    for (let i = 0; i < 400 && final.status !== 'success' && final.status !== 'error'; i++) {
      await new Promise((resolve) => setTimeout(resolve, 10))
      final = service.records()[0]
    }
    expect(final.status).toBe('success')
    expect(final.progress).toBe(100)
    expect(final.logs.some((l) => l.text.includes('用户重新检查发布结果'))).toBe(true)
  })

  it('历史发布记录从本机 Gitea Actions 读取每次发布版本的耗时', async () => {
    const { repo, bare } = makeRepo()
  git(repo, ['remote', 'set-url', 'origin', 'https://gitea.example.test/gitadmin/dawnstack.git'])
    git(repo, ['remote', 'set-url', '--push', 'origin', bare])
    const dir = path.join(repo, '..', '.state-duration')
    fs.mkdirSync(dir, { recursive: true })
    fs.writeFileSync(
      path.join(dir, 'release-runs.json'),
      JSON.stringify({ repoDir: repo, targetRepo: 'ydlixd/Dawnstack', remote: [], remoteFetchedAt: 0, records: [] }),
      'utf8'
    )
    const fetchImpl = vi.fn(async (input: unknown) => {
      const url = String(input)
      if (url.includes('/releases?per_page=30')) {
        return new Response(
          JSON.stringify({
            releases: [
              { tag_name: 'v1.3.5', name: 'Dawnstack v1.3.5', published_at: '2026-12-20T15:00:00Z', assets: [] },
              { tag_name: 'v1.3.6', name: 'Dawnstack v1.3.6', published_at: '2026-12-20T18:38:00Z', assets: [] }
            ]
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } }
        )
      }
      if (url.includes('/actions/tasks')) {
        return new Response(
          JSON.stringify({
            workflow_runs: [
              {
                id: 1,
                name: 'release',
                status: 'success',
                head_branch: 'v1.3.5',
                workflow_id: 'release.yml',
                run_started_at: '2026-12-20T06:50:00Z',
                updated_at: '2026-12-20T07:00:00Z'
              },
              {
                id: 2,
                name: 'release-macos',
                status: 'waiting',
                head_branch: 'v1.3.5',
                workflow_id: 'release-macos.yml',
                run_started_at: '2026-12-20T06:50:00Z',
                updated_at: '2026-12-20T06:50:00Z'
              },
              {
                id: 3,
                name: 'release',
                status: 'success',
                head_branch: 'v1.3.6',
                workflow_id: 'release.yml',
                run_started_at: '2026-12-20T10:15:00Z',
                updated_at: '2026-12-20T10:25:00Z'
              }
            ]
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } }
        )
      }
      return new Response('not found', { status: 404 })
    })
    const service = new ReleaseService(dir, { emit: () => undefined }, { fetchImpl: fetchImpl as unknown as typeof fetch })
    const h = await service.remoteHistory(true)
    expect(h.error).toBeUndefined()
    const r5 = h.items.find((r) => r.tag === 'v1.3.5')
    const r6 = h.items.find((r) => r.tag === 'v1.3.6')
    expect(r5?.durationMs).toBe(10 * 60_000)
    expect(r6?.durationMs).toBe(10 * 60_000)
    expect(r5?.startedAt).toBe('2026-12-20T06:50:00.000Z')
    expect(fetchImpl.mock.calls.some((c) => String(c[0]).includes('/api/v1/repos/gitadmin/dawnstack/actions/tasks'))).toBe(true)
  })
})
